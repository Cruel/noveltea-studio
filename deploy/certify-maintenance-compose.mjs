import { execFileSync } from 'node:child_process'
import { randomUUID, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
if (process.env.NT_DOCKER_TEST !== '1') throw new Error('Set NT_DOCKER_TEST=1 for disposable maintenance Compose certification.')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const image = 'noveltea-maintenance-cert:' + randomUUID().slice(0,8)
assert.match(execFileSync('docker', ['info', '--format', '{{json .SecurityOptions}}'], { encoding: 'utf8' }), /rootless/)
const socket = (process.env.DOCKER_HOST ?? execFileSync('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}'],{encoding:'utf8'}).trim()).replace(/^unix:\/\//,'')
const env = {...process.env}
for (const k of Object.keys(env)) if (k.startsWith('COMPOSE_')) delete env[k]
assert.ok(socket.startsWith('/'), 'Certification requires a local Docker socket')
const seed = `
import { piSessionPathSegment } from '@noveltea/engine'
import { execFileSync } from 'node:child_process'
import { mkdirSync,writeFileSync } from 'node:fs'
import { initializeSchema } from './src/db/compose-init.ts'
import { databaseOptions } from './src/db/options.ts'
import { openSchemaConnection } from './src/db/kysely-connection.ts'
import { encryptionKey,seal } from './src/lib/pi-credential-store.server.ts'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import Database from 'better-sqlite3'
import { Pool } from 'pg'
const repo='/cache/managed/owner/story/repo', worktree='/cache/managed/owner/story/worktrees/thread'
const git=(...a)=>execFileSync('git',['-C',repo,...a],{encoding:'utf8'}).trim()
mkdirSync(repo,{recursive:true});mkdirSync(worktree+'/..',{recursive:true})
git('init','-b','main');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid')
writeFileSync(repo+'/story.md','original');git('add','.');git('commit','-m','original')
const sha=git('rev-parse','HEAD');git('worktree','add','-b','studio/thread',worktree)
writeFileSync(worktree+'/story.md','staged')
execFileSync('git',['-C',worktree,'add','story.md'])
writeFileSync(worktree+'/story.md','private')
writeFileSync(worktree+'/untracked.bin',Buffer.from([0,255,1,2]))
const remoteSources=[]
for(const [owner,id,subdir] of [['owner','remote-a','first'],['owner','remote-b','second'],['other','remote-c','first']]){
 const path='/cache/remotes/'+owner+'/'+id+'/repo'
 mkdirSync(path+'/..',{recursive:true})
 execFileSync('git',['clone','--no-checkout','--no-hardlinks',repo,path])
 execFileSync('git',['-C',path,'remote','set-url','origin','https://example.invalid/private/repo.git'])
 remoteSources.push({owner,id,subdir,path})
}
const now='2026-11-30T00:00:00.000Z'
await initializeSchema('migrate')
const opts=databaseOptions(), c=openSchemaConnection(opts)
try {
await c.db.insertInto('users').values({id:'owner',email:'owner@example.invalid',name:'Owner',role:'admin',createdAt:now,updatedAt:now}).execute()
await c.db.insertInto('users').values({id:'other',email:'other@example.invalid',name:'Other',role:'author',createdAt:now,updatedAt:now}).execute()
for(const id of ['login-a','login-b']) await c.db.insertInto('accounts').values({id,userId:'owner',providerId:'github',accountId:id,accessToken:'synthetic-'+id,createdAt:now,updatedAt:now}).execute()
await c.db.insertInto('piCredentials').values({ownerId:'owner',provider:'fixture',ciphertext:seal('owner','fixture',{type:'api_key',key:'synthetic-key'},encryptionKey()),revision:4,updatedAt:now}).execute()
await c.db.insertInto('ownerSettings').values({ownerId:'owner',roleProfilesJson:'{"saved":true}',defaultBudgetJson:'{}',updatedAt:now}).execute()
for(const {owner,id,subdir,path} of remoteSources) await c.db.insertInto('stories').values({id,ownerId:owner,sourceKind:'github',title:id,repoPath:path,storySubdir:subdir,remoteRepoId:'99',remoteFullName:'private/repo',defaultBranch:'main',createdAt:now,updatedAt:now}).execute()
await c.db.insertInto('stories').values({id:'story',ownerId:'owner',sourceKind:'managed',title:'Story',repoPath:repo,storySubdir:'',createdAt:now,updatedAt:now}).execute()
await c.db.insertInto('threads').values({id:'thread',ownerId:'owner',storyId:'story',title:'Thread',branchName:'studio/thread',worktreePath:worktree,baseSha:sha,defaultMode:'collaborative',roleOverridesJson:'{}',budgetOverridesJson:'{}',archivedAt:now,createdAt:now,updatedAt:now}).execute()
await c.db.insertInto('threadMessages').values({id:'message',ownerId:'owner',threadId:'thread',kind:'author_prompt',body:worktree,commitSha:sha,createdAt:now}).execute()
await c.db.insertInto('threadSteering').values({id:'steer',ownerId:'owner',threadId:'thread',message:'Keep private',status:'pending',createdAt:now}).execute()
} finally {await c.shared.close()}
const piDir='/data/pi-sessions/'+['owner','thread','planner-session'].map(piSessionPathSegment).join('/')
mkdirSync(piDir,{recursive:true})
writeFileSync(piDir+'/session.jsonl',JSON.stringify({type:'session',version:3,id:'session',cwd:piDir+'/..'})+'\\n'+JSON.stringify({type:'custom',id:'anchor',parentId:null,customType:'noveltea-planner-boundary',data:'boundary'})+'\\n')
const backend=opts.backend==='postgres'?new Pool(opts.connection):new Database('/data/checkpoints.sqlite')
const saver=opts.backend==='postgres'?new PostgresSaver(backend,undefined,{schema:'studio_checkpoints'}):new SqliteSaver(backend)
try {const config=await saver.put({configurable:{thread_id:JSON.stringify(['owner','thread']),checkpoint_ns:''}},{v:4,id:'checkpoint',ts:now,channel_values:{storyRoot:worktree,objective:worktree,commitSha:sha,plannerSessionId:'planner-session',plannerContext:{boundaryId:'boundary',commitSha:sha,draftSha:null}},channel_versions:{storyRoot:1,objective:1,commitSha:1,plannerSessionId:1,plannerContext:1},versions_seen:{}},{source:'input',step:0,parents:{}},{storyRoot:1,objective:1,commitSha:1,plannerSessionId:1,plannerContext:1});await saver.putWrites(config,[['objective',worktree]],'pending-task')}
finally {if(opts.backend==='postgres')await backend.end();else backend.close()}
`
try {
execFileSync('docker', ['build', '--target', 'maintenance', '-f', 'deploy/Dockerfile', '-t', image, '.'], { cwd: root, env, stdio: 'inherit' })
for (const pg of [false,true]) for (const populated of [false,true]) {
 const project='nt53cert-'+randomUUID().slice(0,8), dir=mkdtempSync('/tmp/nt53-compose-')
 const config={designRevision:'165291b',generationId:project,observedAt:'2026-11-30T00:00:00.000Z',paths:{data:'/data',workspace:'/cache',dataStage:'/data/migrations/stage',gitStage:'/cache/.cutover-stage',backup:'/offline/backup',manifestPath:'/offline/manifest.json',journalPath:'/maintenance/journal.json',configuration:['/offline/compose.env']},deployment:{kind:'compose',namespace:project,lifecycleLock:'/run/noveltea/controller.lock'},database:pg?{backend:'postgres',sourceUrlEnv:'DATABASE_URL',adminUrlEnv:'NT_MAINTENANCE_ADMIN_URL',storagePath:'/postgres-storage',grantController:true}:{backend:'sqlite'},decisions:{selectedAccounts:[],publicationTargets:[]}}
 const values={NOVELTEA_SKILLS_DIR:dir,NOVELTEA_CLI_DIR:dir,NT_DOCKER_SOCKET:socket,NT_MAINTENANCE_DIR:dir,NT_AGENT_RPC_TOKEN:randomBytes(32).toString('hex'),NT_PI_CREDENTIAL_KEY:randomBytes(32).toString('base64'),BETTER_AUTH_URL:'http://localhost:3000',BETTER_AUTH_SECRET:randomBytes(32).toString('hex'),POSTGRES_PASSWORD:randomBytes(16).toString('hex'),STUDIO_POSTGRES_PASSWORD:randomBytes(16).toString('hex'),STUDIO_CONTROLLER_PASSWORD:randomBytes(16).toString('hex')}
 for(const k of Object.keys(values))delete env[k]
 writeFileSync(join(dir,'compose.env'),Object.entries(values).map(([k,v])=>k+'='+v).join('\n')+'\n',{mode:0o600})
 writeFileSync(join(dir,'config.json'),JSON.stringify(config),{mode:0o600})
 writeFileSync(join(dir,'overlay.yaml'),'services:\n  maintenance:\n    image: '+image+'\n    pull_policy: never\n')
 const base=['compose','--env-file',join(dir,'compose.env'),'-p',project,'-f',join(root,'compose.yaml'),...(pg?['-f',join(root,'compose.postgres.yaml')]:[]),'-f',join(dir,'overlay.yaml'),'--profile','maintenance']
 const run=(...a)=>execFileSync('docker',[...base,...a],{cwd:root,env,encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim()
 const maint=(...a)=>run('run','--rm','--no-deps','maintenance',...a)
 try{
 console.log('Testing',pg?'PostgreSQL':'SQLite',populated?'populated upgrade':'empty install',project)
 if(pg)run('up','-d','--wait','postgres')
 run('run','--rm','--no-deps','-e','STUDIO_DATA_DIR=/data','-e','NT_COMPOSE_CONTROLLER_GRANT=1','--entrypoint','node','maintenance','--import','tsx','--input-type=module','-e',populated?seed:"import {initializeSchema} from './src/db/compose-init.ts';await initializeSchema('migrate')")
 const output=maint('prepare','/offline/config.json','--offline-confirmed')
 console.log(output)
 const digest=output.match(/[0-9a-f]{64}$/)?.[0];assert.ok(digest)
 console.log(maint('stage','/offline/config.json','--offline-confirmed',digest))
 console.log(maint('activate','/offline/config.json','--offline-confirmed',digest))
 console.log(maint('verify','/offline/config.json','--offline-confirmed',digest))
 const verify=`import {readMaintenanceJournal,readCompleteGeneration} from './src/db/storage-generation.ts';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';const j=await readMaintenanceJournal('/maintenance/journal.json');assert.equal(j.phase,'ACTIVATING');assert.equal(Object.keys(j.steps).length,4);await assert.rejects(readCompleteGeneration('/maintenance/journal.json'));const m=JSON.parse(readFileSync('/offline/manifest.json','utf8'));if(m.catalog.evidence.threads.length){const dest=m.catalog.evidence.threads[0].worktreePath;assert.equal(readFileSync(dest+'/story.md','utf8'),'private');assert.deepEqual(readFileSync(dest+'/untracked.bin'),Buffer.from([0,255,1,2]));const stories=m.catalog.storyMappings;assert.equal(stories.find(s=>s.id==='remote-a').repositoryId,stories.find(s=>s.id==='remote-b').repositoryId);assert.notEqual(stories.find(s=>s.id==='remote-a').repositoryId,stories.find(s=>s.id==='remote-c').repositoryId)}console.log('Activation verified')`
 console.log(run('run','--rm','--no-deps','--entrypoint','node','maintenance','--import','tsx','--input-type=module','-e',verify))
 console.log(maint('restore','/offline/config.json','--offline-confirmed'))
 console.log(run('run','--rm','--no-deps','--entrypoint','node','maintenance','--import','tsx','--input-type=module','-e',`import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {readMaintenanceJournal} from './src/db/storage-generation.ts';assert.equal((await readMaintenanceJournal('/maintenance/journal.json')).phase,'RESTORED_LEGACY');if(${populated})assert.equal(readFileSync('/cache/managed/owner/story/worktrees/thread/story.md','utf8'),'private');console.log('Restoration verified')`))
 } finally {try {run('down','-v','--remove-orphans')} finally {rmSync(dir,{recursive:true,force:true})}}
}
console.log('Both maintenance Compose backends passed.')
} finally { execFileSync('docker', ['image', 'rm', image], {stdio:'ignore'}) }
