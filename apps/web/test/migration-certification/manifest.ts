import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { sql } from 'kysely'
import { openSchemaConnection } from '../../src/db/kysely-connection'
import { openCheckpointer } from '../../src/lib/checkpointer.server'
import Database from 'better-sqlite3'
import { Pool } from 'pg'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import type { DisposableState } from './disposable-state'

export async function databaseManifest(state: DisposableState) {
  const { db, shared } = openSchemaConnection(state.options)
  try {
    const tables = (await db.introspection.getTables({ withInternalKyselyTables: true })).filter(table => !table.schema || table.schema === 'public').map(table => table.name).sort()
    const rows: Record<string, Record<string, unknown>[]> = {}
    for (const table of tables) {
      if (table === 'kysely_migration_lock') continue
      const values = (await sql<Record<string, unknown>>`select * from ${sql.table(table)}`.execute(db)).rows
      rows[table] = values.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    }
    return rows
  } finally { await shared.close() }
}

// Same-engine fresh/upgrade equivalence, including constraints and indexes.
export async function schemaManifest(state: DisposableState) {
  const { db, shared } = openSchemaConnection(state.options)
  try {
    const tables = (await db.introspection.getTables({ withInternalKyselyTables: true }))
      .filter(table => !table.schema || table.schema === 'public')
    const definitions = state.options.backend === 'sqlite'
      ? (await sql`select type, name, tbl_name, sql from sqlite_schema where name not like 'sqlite_%' order by type, name`.execute(db)).rows
      : {
        constraints: (await sql`select c.relname as table_name, con.conname as name, pg_get_constraintdef(con.oid) as definition
          from pg_constraint con join pg_class c on c.oid = con.conrelid
          join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' order by c.relname, con.conname`.execute(db)).rows,
        indexes: (await sql`select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by tablename, indexname`.execute(db)).rows,
      }
    return { tables, definitions }
  } finally { await shared.close() }
}

export function git(path: string, ...args: string[]) {
  return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trimEnd()
}
export async function withSaver<T>(state: DisposableState, fn: (saver: Awaited<ReturnType<typeof openCheckpointer>>) => Promise<T>) {
  const saver = await openCheckpointer(state.options, state.data, true)
  try { return await fn(saver) }
  finally { if (saver instanceof SqliteSaver) saver.db.close(); else await saver.end() }
}
export async function checkpointManifest(state: DisposableState) {
  const sort = (rows: unknown[]) => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  if (state.options.backend === 'sqlite') {
    const db = new Database(join(state.data, 'checkpoints.sqlite'), { readonly: true, fileMustExist: true })
    try {
      return Object.fromEntries(['checkpoints', 'writes'].map(table => [table, sort(db.prepare('select * from ' + table).all())]))
    } finally { db.close() }
  }
  const pool = new Pool(state.options.connection)
  try {
    const tables = ['checkpoint_migrations', 'checkpoints', 'checkpoint_blobs', 'checkpoint_writes']
    return Object.fromEntries(await Promise.all(tables.map(async table =>
      [table, sort((await pool.query('select * from studio_checkpoints.' + table)).rows)])))
  } finally { await pool.end() }
}

export async function gitManifest(repo: string, worktree: string) {
  const files: Record<string, string> = {}
  for (const entry of await readdir(worktree, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name === '.git' || entry.parentPath.startsWith(join(worktree, '.git'))) continue
    const path = join(entry.parentPath, entry.name)
    files[path.slice(worktree.length + 1)] = createHash('sha256').update(await readFile(path)).digest('hex')
  }
  return {
    refs: git(repo, 'show-ref'), objects: git(repo, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype) %(objectsize)'),
    worktrees: git(repo, 'worktree', 'list', '--porcelain'), head: git(worktree, 'rev-parse', 'HEAD'),
    index: git(worktree, 'ls-files', '--stage'), status: git(worktree, 'status', '--porcelain=v1', '--untracked-files=all'),
    staged: git(worktree, 'diff', '--cached', '--binary'), unstaged: git(worktree, 'diff', '--binary'), files,
  }
}
