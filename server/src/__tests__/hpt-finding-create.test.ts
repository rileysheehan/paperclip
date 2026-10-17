// Own Vasco Python/client/filer -> HTTP -> real native issue route + disposable PostgreSQL.
// Authentication and /agents/me are explicit fixtures; all creation/access/idempotency are native.
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {PassThrough} from 'node:stream';
import {startWorkerRpcHost} from '../../../packages/plugins/sdk/src/worker-rpc-host.js';
import {definePlugin} from '../../../packages/plugins/sdk/src/define-plugin.js';
import {createHostClientHandlers} from '../../../packages/plugins/sdk/src/host-client-factory.js';
import express from 'express';
import request from 'supertest';
import {eq,sql} from 'drizzle-orm';
import {beforeAll,afterAll,afterEach,describe,it,expect} from 'vitest';
import {createDb,companies,companyMemberships,agents,projects,plugins,agentApiKeys,issues,heartbeatRuns,
  issueComments,agentWakeupRequests,issueCreateIdempotencyKeys} from '@paperclipai/db';
import {getEmbeddedPostgresTestSupport,startEmbeddedPostgresTestDatabase} from './helpers/embedded-postgres.js';
import {drainHeartbeatRunsToQuiescence} from './helpers/drain-heartbeat-runs.js';
import {issueRoutes} from '../routes/issues.js';
import {agentRoutes} from '../routes/agents.js';
import {heartbeatService} from '../services/heartbeat.js';
import {buildHostServices} from '../services/plugin-host-services.js';
import {ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_DAYS} from '../services/issues.js';
import {errorHandler} from '../middleware/index.js';
const exec=promisify(execFile),COMPANY='e6cb5cb2-d8a5-4904-bbb9-2f3ef231ea96',VASCO='66c4adce-88bb-4527-bf44-9b22899ec379';
const ROOT=process.env.HPT_AGENTS_ROOT;if(!ROOT)throw Error('private preparation ROOT required');
const support=await getEmbeddedPostgresTestSupport();if(!support.supported)throw Error(support.reason);
let temp:Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>,db:ReturnType<typeof createDb>;
beforeAll(async()=>{temp=await startEmbeddedPostgresTestDatabase('hpt-native-create-');db=createDb(temp.connectionString);},30000);
afterAll(async()=>{await temp?.cleanup();});
afterEach(async()=>{await db.update(heartbeatRuns).set({status:'succeeded',finishedAt:new Date()}).where(eq(heartbeatRuns.status,'running'));
  await drainHeartbeatRunsToQuiescence(db,heartbeatService(db));
  await db.execute(sql`set client_min_messages to warning`);await db.execute(sql`truncate table companies, plugins cascade`);});
async function fixture(){
  const user='fixture-owner',projectId=randomUUID(),keyId=randomUUID(),blockedRun=randomUUID(),pluginId=randomUUID();
  await db.insert(companies).values({id:COMPANY,name:'Disposable native finding',issuePrefix:'MER'});
  await db.insert(companyMemberships).values({companyId:COMPANY,principalType:'user',principalId:user,status:'active',membershipRole:'owner'});
  await db.insert(agents).values({id:VASCO,companyId:COMPANY,name:'Vasco',role:'engineer',status:'idle',adapterType:'process',
    adapterConfig:{command:'true'},runtimeConfig:{heartbeat:{maxConcurrentRuns:1}}});
  await db.insert(projects).values({id:projectId,companyId:COMPANY,name:'Vasco fixture',status:'in_progress'});
  const scope={kind:'task_bridge',projectId};
  await db.insert(agentApiKeys).values({id:keyId,agentId:VASCO,companyId:COMPANY,name:'fixture',keyHash:'not-a-live-key',responsibleUserId:user,scopeConfig:scope as any});
  await db.insert(heartbeatRuns).values({id:blockedRun,companyId:COMPANY,agentId:VASCO,status:'running',invocationSource:'assignment',contextSnapshot:{issueId:randomUUID()}});
  await db.insert(plugins).values({id:pluginId,pluginKey:'mercury.agent-bridge',packageName:'fixture',version:'0.11.0',status:'ready',manifestJson:{} as any});
  const services=buildHostServices(db,pluginId,'mercury.agent-bridge',{forPlugin:()=>({emit:async()=>{},subscribe:()=>{}})} as any);
  const bridge=await import(pathToFileURL(join(ROOT!,'paperclip/plugins/mercury-agent-bridge/dist/worker.js')).href);
  const handlers=createHostClientHandlers({pluginId,capabilities:['issue.comments.create','issues.wakeup','agents.read','issues.read'],services});
  const input=new PassThrough(),output=new PassThrough();let context:any,buffer='',initialized!:(x:unknown)=>void;
  const ready=new Promise(resolve=>{initialized=resolve;});
  const host=startWorkerRpcHost({plugin:definePlugin({async setup(c){context=c;}}),stdin:input,stdout:output,rpcTimeoutMs:8000});
  const reply=(x:unknown)=>input.write(JSON.stringify(x)+'\n');
  output.on('data',chunk=>{buffer+=chunk;while(buffer.includes('\n')){
    const end=buffer.indexOf('\n'),row=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
    if(row.id==='init'){initialized(row);continue;}if(!row.method)continue;
    Promise.resolve().then(()=>(handlers as any)[row.method](row.params,{invocationScope:{companyId:COMPANY}})).then(
      result=>reply({jsonrpc:'2.0',id:row.id,result}),error=>reply({jsonrpc:'2.0',id:row.id,error:{code:-32000,message:String(error.message)}}));
  }});
  reply({jsonrpc:'2.0',id:'init',method:'initialize',params:{manifest:{id:'mercury.agent-bridge',version:'0.11.0',apiVersion:1,capabilities:[]},config:{}}});
  expect(await ready).not.toHaveProperty('error');bridge._test.setCtx(context);bridge._test.hits.clear();
  const actor={type:'agent',agentId:VASCO,companyId:COMPANY,source:'agent_key',keyId,keyScope:scope,responsibleUserId:user};
  let loss=false,posts:any[]=[];const app=express();app.use(express.json());
  app.use((req,res,next)=>{if(req.header('Authorization')!=='Bearer fixture-vasco'){res.status(403).json({});return;}
    (req as any).actor=actor;next();});
  app.get('/api/agents/me',(_req,res)=>res.json({id:VASCO,companyId:COMPANY,role:'engineer',status:'idle'}));
  app.use((req,res,next)=>{if(req.method==='POST'&&req.path==='/api/companies/'+COMPANY+'/issues'){
    posts.push(structuredClone(req.body));if(loss){loss=false;const original=res.json.bind(res);
      res.json=((_value:any)=>{res.status(503);return original({error:'injected lost reply after commit'});}) as any;}}
    next();});
  for(const suffix of ['', '/read'])app.post('/api/plugins/mercury.agent-bridge/api/issues/:id/evidence'+suffix,async(req,res)=>{
    const result=await bridge.handle({routeKey:suffix?'evidence-read':'evidence',companyId:COMPANY,params:{issueId:req.params.id},
      query:{},body:req.body,actor:{actorType:'agent',agentId:VASCO}});
    res.status(result.status).json(result.body);});
  app.use('/api',issueRoutes(db,{} as never));app.use('/api',agentRoutes(db));app.use(errorHandler);
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));
  const base='http://127.0.0.1:'+(server.address() as any).port;
  const directory=await mkdtemp(join(process.env.TMPDIR!,'hpt-creation-'));
  const credential=join(directory,'.config/mercury-creds/vasco/paperclip-bridge');await mkdir(credential,{recursive:true});
  await writeFile(join(credential,'ids.json'),JSON.stringify({agentId:VASCO,companyId:COMPANY,projectId,apiUrl:base}));
  await writeFile(join(credential,'credential'),'fixture-vasco');
  const run=async(action:string,allowance=0)=>{const p=await exec('/usr/bin/python3',[join(ROOT!,'hermes/tests/hpt_creation_client.py'),action,directory,String(allowance)],
    {timeout:20000,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});return JSON.parse(p.stdout);};
  return {app,run,directory,projectId,blockedRun,posts,lose(){loss=true;},
    async close(){host.stop();input.destroy();output.destroy();await new Promise<void>(r=>server.close(()=>r()));await rm(directory,{recursive:true,force:true});}};
}
describe('native new-finding create boundary',()=>{
  it('adopts a committed unknown create using the exact native key/generation without a second issue',async()=>{
    const f=await fixture();try{
      await f.run('stage');f.lose();const first=await f.run('consume',1);expect(first.gaps.length).toBeGreaterThan(0);
      expect(await db.select().from(issues)).toHaveLength(1);expect(f.posts).toHaveLength(1);
      const second=await f.run('consume',1);expect(second.bindings).toHaveLength(1);expect(f.posts).toHaveLength(2);
      expect(f.posts[1]).toEqual(f.posts[0]);expect(f.posts[0].idempotencyKey).toMatch(/:1$/);
      const [row]=await db.select().from(issues);expect(row.assigneeAgentId).toBe(VASCO);expect(row.projectId).toBe(f.projectId);
      expect(row.createdByAgentId).toBe(VASCO);expect(row.originKind).toBe('task_bridge');expect(row.parentId).toBeNull();
      expect(row.identifier).toMatch(/^MER-/);expect(await db.select().from(issueCreateIdempotencyKeys)).toHaveLength(1);
      const third=await f.run('consume',0);expect(third.reserved_writes).toBe(0);expect(f.posts).toHaveLength(2);
      expect(await db.select().from(issues)).toHaveLength(1);
    }finally{await f.close();}
  },30000);
  it('a closed original is recovered without a new generation or replacement',async()=>{
    const f=await fixture();try{
      await f.run('stage');f.lose();await f.run('consume',1);
      const [first]=await db.select().from(issues);await db.update(issues).set({status:'done'}).where(eq(issues.id,first.id));
      const recovered=await f.run('consume',3);expect(recovered.bindings).toHaveLength(1);
      expect(recovered.gaps.some((x:any)=>x.reason.includes('closed/owner-changed'))).toBe(true);
      expect(f.posts).toHaveLength(2);expect(f.posts[0]).toEqual(f.posts[1]);expect(await db.select().from(issues)).toHaveLength(1);
      expect(await db.select().from(issueComments)).toHaveLength(0);
    }finally{await f.close();}
  },30000);
  it('the native task-bridge identity cannot use company run telemetry or an exact heartbeat read',async()=>{
    const f=await fixture();try{
      const feed=await request(f.app).get('/api/companies/'+COMPANY+'/heartbeat-runs?limit=200').set('Authorization','Bearer fixture-vasco');
      expect(feed.status).toBe(403);expect(feed.body.error).toContain('telemetry');
      const exact=await request(f.app).get('/api/heartbeat-runs/'+f.blockedRun).set('Authorization','Bearer fixture-vasco');
      expect(exact.status).toBe(403);
      expect(await db.select().from(issues)).toHaveLength(0);
    }finally{await f.close();}
  },30000);
  it('the native project boundary still refuses an outside create, with no fallback',async()=>{
    const f=await fixture();try{
      await f.run('stage');await f.run('consume',1);const body={...f.posts[0],idempotencyKey:f.posts[0].idempotencyKey+'-outside',projectId:randomUUID()};
      const response=await request(f.app).post('/api/companies/'+COMPANY+'/issues').set('Authorization','Bearer fixture-vasco').send(body);
      expect(response.status).toBe(403);expect(await db.select().from(issues)).toHaveLength(1);
    }finally{await f.close();}
  },30000);
  it('documents the actual native seven-day key expiry; local unknown intents must stop before it',async()=>{
    const f=await fixture();try{
      expect(ISSUE_CREATE_IDEMPOTENCY_KEY_RETENTION_DAYS).toBe(7);await f.run('stage');await f.run('consume',1);
      const [first]=await db.select().from(issues);
      await db.update(issueCreateIdempotencyKeys).set({createdAt:new Date(Date.now()-8*24*3600*1000)});
      // Open-title dedupe is a separate short-lived guard, not durable create identity.
      await db.update(issues).set({status:'done'}).where(eq(issues.id,first.id));
      const response=await request(f.app).post('/api/companies/'+COMPANY+'/issues').set('Authorization','Bearer fixture-vasco').send(f.posts[0]);
      expect(response.status).toBe(201);expect(response.body.id).not.toBe(first.id);expect(await db.select().from(issues)).toHaveLength(2);
    }finally{await f.close();}
  },30000);
  it('joins the immutable finding through exact native comment/wake/started auditor without claiming manager disposition',async()=>{
    const f=await fixture();try{
      await f.run('stage');const r=await f.run('consume',3);expect(r.bindings).toHaveLength(1);expect(r.gaps).toEqual([]);
      const [comment]=await db.select().from(issueComments);expect(comment).toBeTruthy();
      const [wake]=await db.select().from(agentWakeupRequests).where(sql`${agentWakeupRequests.payload}->>'commentId' = ${comment.id}`);
      expect(wake).toBeTruthy();expect(wake.agentId).toBe(VASCO);expect(wake.payload).toMatchObject({issueId:comment.issueId,commentId:comment.id});
      await db.update(heartbeatRuns).set({status:'succeeded',finishedAt:new Date()}).where(eq(heartbeatRuns.id,f.blockedRun));
      let started:any;
      for(let n=0;n<100;n++){
        await heartbeatService(db).resumeQueuedRuns();
        [started]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId,wake.id));
        if(started?.startedAt&&started?.contextSnapshot?.paperclipWake?.commentIds?.includes(comment.id))break;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      expect(started?.startedAt).toBeTruthy();expect(started.agentId).toBe(VASCO);
      expect(started.contextSnapshot.issueId).toBe(comment.issueId);expect(started.contextSnapshot.paperclipWake.commentIds).toContain(comment.id);
      const recovered=await f.run('consume',0);expect(recovered.direct.verified).toHaveLength(1);
      const status=await f.run('status');expect(status.owner_run_verified).toBe(true);expect(status.state).toBe('disposition_pending');
      expect(status.disposition_pending).toHaveLength(1);expect(status.behavior_improved).toBe('unproved');expect(f.posts).toHaveLength(1);
    }finally{await f.close();}
  },30000);
});
