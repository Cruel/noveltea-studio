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
import { initializeSchema } from './src/db/maintenance/legacy-fixture-init.ts'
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
 if(id==='remote-a'){
  const rg=(...a)=>execFileSync('git',['-C',path,...a],{encoding:'utf8'}).trim()
  rg('config','user.name','Fixture');rg('config','user.email','fixture@example.invalid')
  for(const thread of ['published','fork']){
   const dest=path+'/../worktrees/'+thread
   mkdirSync(dest+'/..',{recursive:true})
   rg('worktree','add','-b','studio/'+thread,dest,sha)
   if(thread==='published'){
    mkdirSync(dest+'/first',{recursive:true});writeFileSync(dest+'/first/story.md','historic draft')
    execFileSync('git',['-C',dest,'add','first/story.md'])
    const tree=execFileSync('git',['-C',dest,'write-tree'],{encoding:'utf8'}).trim()
    const draft=execFileSync('git',['-C',dest,'commit-tree',tree,'-p',sha,'-m','private draft'],{encoding:'utf8'}).trim()
    rg('update-ref','refs/noveltea/draft/published',draft)
    rg('update-ref','refs/noveltea/rescue/published',draft)
   }
  }
  // Keep configs identical for consolidation; the other clone gets these below.
 }
 if(owner==='owner'){
  execFileSync('git',['-C',path,'config','user.name','Fixture'])
  execFileSync('git',['-C',path,'config','user.email','fixture@example.invalid'])
 }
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
const remoteRoot='/cache/remotes/owner/remote-a/worktrees/'
for(const id of ['published','fork']){
 await c.db.insertInto('threads').values({id,ownerId:'owner',storyId:'remote-a',title:id,branchName:'studio/'+id,worktreePath:remoteRoot+id,baseSha:sha,defaultMode:'collaborative',roleOverridesJson:'{}',budgetOverridesJson:'{}',archivedAt:id==='published'?now:null,parentThreadId:id==='fork'?'published':null,forkedFromCheckpointId:id==='fork'?'history-001':null,forkedFromCommitSha:id==='fork'?sha:null,createdAt:now,updatedAt:now}).execute()
 await c.db.insertInto('publications').values({id:'pub-'+id,ownerId:'owner',threadId:id,provider:'github',remoteBranch:'studio/'+id,targetBranch:'release',headSha:sha,phase:id==='published'?'linked':'pending',number:id==='published'?7:null,url:id==='published'?'https://example.invalid/private/repo/pull/7':null,createdAt:now,updatedAt:now}).execute()
}
await c.db.insertInto('threadMessages').values({id:'message',ownerId:'owner',threadId:'thread',kind:'author_prompt',body:worktree,commitSha:sha,createdAt:now}).execute()
await c.db.insertInto('threadSteering').values({id:'steer',ownerId:'owner',threadId:'thread',message:'Keep private',status:'pending',createdAt:now}).execute()
} finally {await c.shared.close()}
const piDir='/data/pi-sessions/'+['owner','thread','planner-session'].map(piSessionPathSegment).join('/')
mkdirSync(piDir,{recursive:true})
writeFileSync(piDir+'/session.jsonl',JSON.stringify({type:'session',version:3,id:'session',cwd:piDir+'/..'})+'\\n'+JSON.stringify({type:'custom',id:'anchor',parentId:null,customType:'noveltea-planner-boundary',data:'boundary'})+'\\n')
const backend=opts.backend==='postgres'?new Pool(opts.connection):new Database('/data/checkpoints.sqlite')
const saver=opts.backend==='postgres'?new PostgresSaver(backend,undefined,{schema:'studio_checkpoints'}):new SqliteSaver(backend)
try {const config=await saver.put({configurable:{thread_id:JSON.stringify(['owner','thread']),checkpoint_ns:''}},{v:4,id:'checkpoint',ts:now,channel_values:{storyRoot:worktree,objective:worktree,commitSha:sha,plannerSessionId:'planner-session',plannerContext:{boundaryId:'boundary',commitSha:sha,draftSha:null}},channel_versions:{storyRoot:1,objective:1,commitSha:1,plannerSessionId:1,plannerContext:1},versions_seen:{}},{source:'input',step:0,parents:{}},{storyRoot:1,objective:1,commitSha:1,plannerSessionId:1,plannerContext:1});await saver.putWrites(config,[['objective',worktree]],'pending-task')
const remoteRoot='/cache/remotes/owner/remote-a/worktrees/published/first'
const draft=execFileSync('git',['-C',remoteRoot+'/..','rev-parse','refs/noveltea/draft/published'],{encoding:'utf8'}).trim()
const channels={storyRoot:remoteRoot,objective:remoteRoot,commitSha:sha,draftSha:draft,draftRefs:['refs/noveltea/draft/published'],rescueRef:'refs/noveltea/rescue/published'}
const versions=Object.fromEntries(Object.keys(channels).map(k=>[k,1]))
for(const ns of ['', 'review:1']){
 const first=await saver.put({configurable:{thread_id:JSON.stringify(['owner','published']),checkpoint_ns:ns}},{v:4,id:'history-001',ts:now,channel_values:channels,channel_versions:versions,versions_seen:{}},{source:'input',step:0,parents:{}},versions)
 const second=await saver.put(first,{v:4,id:'history-002',ts:now,channel_values:channels,channel_versions:versions,versions_seen:{}},{source:'loop',step:1,parents:{}},{})
 await saver.putWrites(second,[['__pregel_tasks',{node:'independent_review',args:{state:{storyRoot:remoteRoot,objective:remoteRoot}}}],['objective',remoteRoot]],'review-task','review:0')
}
}
finally {if(opts.backend==='postgres')await backend.end();else backend.close()}
`
try {
execFileSync('docker', ['build', '--target', 'maintenance', '-f', 'deploy/Dockerfile', '-t', image, '.'], { cwd: root, env, stdio: 'inherit' })
for (const pg of [false,true]) for (const scenario of ['empty','populated','crash']) {
 const populated=scenario!=='empty'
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
 // The preload is mounted only in this disposable certification. It kills
 // the process synchronously at an observed real operation boundary.
 writeFileSync(join(dir,'fault.mjs'),"import {subscribe} from 'node:diagnostics_channel';subscribe('noveltea.maintenance.boundary',event=>{if(event===process.env.CERT_FAULT){console.error('CERT_CRASH:'+event);process.kill(process.pid,'SIGKILL')}})")
 const crash=(point,command,...args)=>{
  assert.throws(()=>run('run','--rm','--no-deps','-e','CERT_FAULT='+point,'--entrypoint','sh','maintenance','-c','node "$@" & wait $!','sh','--import','tsx','--import','/offline/fault.mjs','src/db/maintenance/cli.ts',command,'/offline/config.json','--offline-confirmed',...args),e=>e.status===137)
  console.log('Injected process loss:',point)
 }
 const phase=(expected)=>run('run','--rm','--no-deps','--entrypoint','node','maintenance','--import','tsx','--input-type=module','-e',`import assert from 'node:assert/strict';import {readMaintenanceJournal,readCompleteGeneration} from './src/db/storage-generation.ts';assert.equal((await readMaintenanceJournal('/maintenance/journal.json')).phase,'${expected}');await assert.rejects(readCompleteGeneration('/maintenance/journal.json'));console.log('Startup blocked at ${expected}')`)
 try{
 console.log('Testing',pg?'PostgreSQL':'SQLite',scenario,project)
 if(pg)run('up','-d','--wait','postgres')
 run('run','--rm','--no-deps','-e','STUDIO_DATA_DIR=/data','-e','NT_COMPOSE_CONTROLLER_GRANT=1','--entrypoint','node','maintenance','--import','tsx','--input-type=module','-e',populated?seed:"import {initializeSchema} from './src/db/maintenance/legacy-fixture-init.ts';await initializeSchema('migrate')")
 if(scenario==='populated'){
  crash('backup:entry','prepare');console.log(phase('QUIESCING'))
 }
 const output=maint('prepare','/offline/config.json','--offline-confirmed',...(scenario==='populated'?['--retry']:[]))
 console.log(output)
 const digest=output.match(/[0-9a-f]{64}$/)?.[0];assert.ok(digest)
 if(scenario==='populated'){
  for(const [i,point] of ['stage:database-copy','sql:shadow-graph','checkpoint:before-commit','stage:object-union','stage:before-journal'].entries()){
   crash(point,'stage',digest,...(i?['--retry']:[]));console.log(phase('BACKED_UP'))
  }
 }
 console.log(maint('stage','/offline/config.json','--offline-confirmed',digest,...(scenario==='populated'?['--retry']:[])))
 if(scenario==='crash'){
  crash(pg?'checkpoint:rewritten':'activate:remove-checkpoints.sqlite','activate',digest);console.log(phase('ACTIVATING'))
  crash('restore:remove-entry','restore');console.log(phase('ACTIVATING'))
  if(pg){crash('restore:database-rename','restore');console.log(phase('ACTIVATING'))}
  crash('restore:before-journal','restore');console.log(phase('ACTIVATING'))
 }else{
 console.log(maint('activate','/offline/config.json','--offline-confirmed',digest))
 if(populated){crash('verify:before-receipt','verify',digest);console.log(phase('ACTIVATING'))}
 console.log(maint('verify','/offline/config.json','--offline-confirmed',digest))
 const verify=`import {readMaintenanceJournal,readCompleteGeneration} from './src/db/storage-generation.ts';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';const j=await readMaintenanceJournal('/maintenance/journal.json');assert.equal(j.phase,'ACTIVATING');assert.equal(Object.keys(j.steps).length,4);await assert.rejects(readCompleteGeneration('/maintenance/journal.json'));const m=JSON.parse(readFileSync('/offline/manifest.json','utf8'));if(m.catalog.evidence.threads.length){const dest=m.catalog.evidence.threads.find(t=>t.id==='thread').worktreePath;assert.equal(readFileSync(dest+'/story.md','utf8'),'private');assert.deepEqual(readFileSync(dest+'/untracked.bin'),Buffer.from([0,255,1,2]));const stories=m.catalog.storyMappings;assert.equal(stories.find(s=>s.id==='remote-a').repositoryId,stories.find(s=>s.id==='remote-b').repositoryId);assert.notEqual(stories.find(s=>s.id==='remote-a').repositoryId,stories.find(s=>s.id==='remote-c').repositoryId)}console.log('Activation verified')`
 console.log(run('run','--rm','--no-deps','--entrypoint','node','maintenance','--import','tsx','--input-type=module','-e',verify))
 }
 console.log(maint('restore','/offline/config.json','--offline-confirmed'))
 console.log(run('run','--rm','--no-deps','--entrypoint','node','maintenance','--import','tsx','--input-type=module','-e',`import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {readMaintenanceJournal} from './src/db/storage-generation.ts';assert.equal((await readMaintenanceJournal('/maintenance/journal.json')).phase,'RESTORED_LEGACY');if(${populated})assert.equal(readFileSync('/cache/managed/owner/story/worktrees/thread/story.md','utf8'),'private');console.log('Restoration verified')`))
 } finally {try {run('down','-v','--remove-orphans')} finally {rmSync(dir,{recursive:true,force:true})}}
}
console.log('Both maintenance Compose backends passed.')
} finally { execFileSync('docker', ['image', 'rm', image], {stdio:'ignore'}) }
