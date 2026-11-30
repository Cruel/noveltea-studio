import { sql, type Kysely } from 'kysely'
import type { MigrationBackend } from './migrations/cutover-column'

type Db = Kysely<any>
type Index = { table: string; columns: string[]; kind: 'primary' | 'unique' | 'index'; name: string | null; unique: boolean }
type ForeignKey = { table: string; columns: string[]; referencedTable: string; referencedColumns: string[]; onUpdate: string; onDelete: string }
type Defaults = { table: string; column: string; value: string }[]
const ordered = <T>(rows: T[]): T[] => rows.sort((a, b) => {
  const aa = JSON.stringify(a), bb = JSON.stringify(b)
  return aa < bb ? -1 : aa > bb ? 1 : 0
})
const normalizeAction = (action: string) => action.toUpperCase()
const pgAction = (action: string) => ({ a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }[action] ?? action)
const defaultValue = (value: string) => value.replace(/::(?:text|integer|bigint)\b/g, '').replace(/^\((.*)\)$/, '$1')

/** Constraint names backing auto-created SQLite indexes are intentionally
 * engine-specific. Compare actual ordered keys, uniqueness and FK actions.
 * CHECK behavior is independently exercised against both real engines;
 * named CHECKs and counts here detect dropped or extra constraints. */
export async function schemaConstraintProfile(db: Db, backend: MigrationBackend) {
  db = db.withoutPlugins()
  const tables = (await db.introspection.getTables()).map(t => t.name).sort()
  const indexes: Index[] = []
  const foreignKeys: ForeignKey[] = []
  const defaults: Defaults = []
  const checks: { table: string; count: number; named: string[] }[] = []
  if (backend === 'sqlite') {
    for (const table of tables) {
      const info = (await sql<{ name: string; dflt_value: string | null }>`
        select name, dflt_value from pragma_table_info(${table})`.execute(db)).rows
      for (const c of info) if (c.dflt_value !== null) defaults.push({ table, column: c.name, value: defaultValue(c.dflt_value) })
      const idx = (await sql<{ name: string; origin: string; unique_flag: number; partial: number }>`
        select name, origin, "unique" as unique_flag, partial from pragma_index_list(${table})`.execute(db)).rows
      for (const i of idx) {
        if (i.partial) throw new Error('Unexpected partial index in parity profile: ' + i.name)
        const columns = (await sql<{ name: string; desc: number }>`
          select name, "desc" from pragma_index_xinfo(${i.name}) where "key" = 1 order by seqno`.execute(db)).rows
        if (columns.some(c => !c.name || c.desc)) throw new Error('Unexpected expression or descending index: ' + i.name)
        indexes.push({ table, columns: columns.map(c => c.name),
          kind: i.origin === 'pk' ? 'primary' : i.origin === 'u' ? 'unique' : 'index',
          name: i.origin === 'c' ? i.name : null, unique: i.unique_flag === 1 })
      }
      const fks = (await sql<{ id: number; seq: number; referenced_table: string; from_col: string; to_col: string; on_update: string; on_delete: string }>`
        select id, seq, "table" as referenced_table, "from" as from_col, "to" as to_col, on_update, on_delete
        from pragma_foreign_key_list(${table}) order by id, seq`.execute(db)).rows
      const byId = new Map<number, ForeignKey>()
      for (const fk of fks) {
        let key = byId.get(fk.id)
        if (!key) {
          key = { table, columns: [], referencedTable: fk.referenced_table, referencedColumns: [],
            onUpdate: normalizeAction(fk.on_update), onDelete: normalizeAction(fk.on_delete) }
          byId.set(fk.id, key)
        }
        key.columns.push(fk.from_col); key.referencedColumns.push(fk.to_col)
      }
      foreignKeys.push(...byId.values())
      const definition = (await sql<{ definition: string }>`select sql as definition from sqlite_schema where type = 'table' and name = ${table}`.execute(db)).rows[0]!.definition
      // Studio's DDL uses quoted constraint names and does not include CHECK
      // in a string literal. Compare check inventory plus real rejection tests.
      const count = [...definition.matchAll(/\bcheck\s*\(/gi)].length
      const named = [...definition.matchAll(/\bconstraint\s+"([^"]+)"\s+check\s*\(/gi)].map(m => m[1]!).sort()
      checks.push({ table, count, named })
    }
  } else {
    const values = (await sql<{ table_name: string; column_name: string; value: string }>`
      select t.relname as table_name, a.attname as column_name, pg_get_expr(d.adbin,d.adrelid) as value
      from pg_attrdef d join pg_class t on t.oid=d.adrelid join pg_namespace n on n.oid=t.relnamespace
      join pg_attribute a on a.attrelid=t.oid and a.attnum=d.adnum where n.nspname=current_schema()`.execute(db)).rows
    for (const r of values) if (tables.includes(r.table_name)) defaults.push({ table: r.table_name, column: r.column_name, value: defaultValue(r.value) })
    const rows = (await sql<{ table_name: string; name: string; columns: string[]; is_unique: boolean; is_primary: boolean; constraint_type: string | null; partial: boolean; expression: boolean; descending: boolean }>`
      select t.relname as table_name, i.relname as name, x.indisunique as is_unique, x.indisprimary as is_primary,
        (select c.contype::text from pg_constraint c where c.conindid=i.oid and c.contype in ('p','u') limit 1) as constraint_type,
        array(select a.attname::text from unnest(x.indkey) with ordinality k(attnum,ord)
          join pg_attribute a on a.attrelid=t.oid and a.attnum=k.attnum order by k.ord) as columns,
        x.indpred is not null as partial, x.indexprs is not null as expression,
        exists(select 1 from unnest(x.indoption) opt where opt & 1 = 1) as descending
      from pg_index x join pg_class t on t.oid=x.indrelid join pg_class i on i.oid=x.indexrelid
      join pg_namespace n on n.oid=t.relnamespace where n.nspname=current_schema()`.execute(db)).rows
    for (const r of rows) if (tables.includes(r.table_name)) {
      if (r.partial || r.expression || r.descending) throw new Error('Unexpected partial/expression/descending index: ' + r.name)
      indexes.push({ table: r.table_name, columns: r.columns, kind: r.is_primary ? 'primary' : r.constraint_type === 'u' ? 'unique' : 'index',
        name: r.constraint_type ? null : r.name, unique: r.is_unique })
    }
    const fks = (await sql<{ table_name: string; columns: string[]; ref_table: string; ref_columns: string[]; on_update: string; on_delete: string; deferrable: boolean; validated: boolean }>`
      select t.relname as table_name, ref.relname as ref_table, c.confupdtype::text as on_update, c.confdeltype::text as on_delete,
        c.condeferrable as deferrable, c.convalidated as validated,
        array(select a.attname::text from unnest(c.conkey) with ordinality k(attnum,ord)
          join pg_attribute a on a.attrelid=t.oid and a.attnum=k.attnum order by k.ord) as columns,
        array(select a.attname::text from unnest(c.confkey) with ordinality k(attnum,ord)
          join pg_attribute a on a.attrelid=ref.oid and a.attnum=k.attnum order by k.ord) as ref_columns
      from pg_constraint c join pg_class t on t.oid=c.conrelid join pg_class ref on ref.oid=c.confrelid
      join pg_namespace n on n.oid=t.relnamespace where n.nspname=current_schema() and c.contype='f'`.execute(db)).rows
    for (const fk of fks) if (tables.includes(fk.table_name)) {
      if (fk.deferrable || !fk.validated) throw new Error('Unexpected deferred/unvalidated foreign key')
      foreignKeys.push({ table: fk.table_name, columns: fk.columns, referencedTable: fk.ref_table, referencedColumns: fk.ref_columns,
        onUpdate: pgAction(fk.on_update), onDelete: pgAction(fk.on_delete) })
    }
    const rowsChecks = (await sql<{ table_name: string; name: string; definition: string }>`
      select t.relname as table_name, c.conname as name, pg_get_constraintdef(c.oid) as definition
      from pg_constraint c join pg_class t on t.oid=c.conrelid join pg_namespace n on n.oid=t.relnamespace
      where n.nspname=current_schema() and c.contype='c'`.execute(db)).rows
    // Existing inline checks are automatically named on PostgreSQL. New
    // named checks must be present verbatim on both engines.
    const oldInline = new Set(['threads_next_default_mode_check', 'thread_messages_next_kind_check',
      'thread_steering_next_status_check', 'publications_next_provider_check', 'publications_next_phase_check',
      'threads_default_mode_check', 'thread_messages_kind_check', 'thread_steering_status_check',
      'publications_provider_check', 'publications_phase_check'])
    for (const table of tables) {
      const rs = rowsChecks.filter(r => r.table_name === table)
      checks.push({ table, count: rs.length, named: rs.filter(r => !oldInline.has(r.name)).map(r => r.name).sort() })
    }
  }
  return { indexes: ordered(indexes), foreignKeys: ordered(foreignKeys), defaults: ordered(defaults), checks: ordered(checks) }
}
