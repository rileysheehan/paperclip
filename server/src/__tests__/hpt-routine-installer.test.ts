// Actual Python installer -> HTTP -> native routine route/service -> disposable PostgreSQL.
// Actor authentication/current run/accepted human card are explicit fixtures, not live proof.
import { randomUUID, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, afterAll, afterEach, describe, it, expect } from 'vitest';
import { createDb, companies, companyMemberships, agents, projects, routines, heartbeatRuns } from '@paperclipai/db';
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from './helpers/embedded-postgres.js';
import { routineService } from '../services/routines.js';
import { routineRoutes } from '../routes/routines.js';
import { errorHandler } from '../middleware/index.js';
const exec=promisify(execFile);
const COMPANY='e6cb5cb2-d8a5-4904-bbb9-2f3ef231ea96', MARIN='1b9aba8c-8dd8-4320-8242-634780750346';
const ISSUE='229729a5-b43d-4993-b942-2be944c989cf', ROUTINE='10805e12-1a7f-42ae-bc0e-7e2b137c345c';
const RILEY='jwEU6vknTwIXaP1IBOhH6Erp6oqNYGjk', KEELY='40f72ae0-96bf-47c0-a67d-dcf8e43f99b1';
const ROOT=process.env.HPT_AGENTS_ROOT;
if (!ROOT) throw new Error('HPT_AGENTS_ROOT must name private preparation worktree');
const head='a'.repeat(40), revision='fixture-decision-revision';
const support=await getEmbeddedPostgresTestSupport();
if(!support.supported)throw new Error('Native installer requires disposable PostgreSQL: '+support.reason);
let temp:Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>,db:ReturnType<typeof createDb>;
beforeAll(async()=>{temp=await startEmbeddedPostgresTestDatabase('hpt-routine-');db=createDb(temp.connectionString);},30000);
afterAll(async()=>{await temp?.cleanup();});
afterEach(async()=>{await db.execute(sql`set client_min_messages to warning`);await db.execute(sql`truncate table companies cascade`);});
async function fixture() {
  await db.insert(companies).values({id:COMPANY,name:'Isolated HPT installer',issuePrefix:'HPT'});
  await db.insert(companyMemberships).values({companyId:COMPANY,principalType:'user',principalId:RILEY,status:'active',membershipRole:'owner'});
  for(const id of [MARIN,KEELY])await db.insert(agents).values({id,companyId:COMPANY,name:id,role:id===MARIN?'ceo':'engineer',status:'idle',adapterType:'process',adapterConfig:{command:'true'}});
  const projectId=randomUUID();await db.insert(projects).values({id:projectId,companyId:COMPANY,name:'Fixture',status:'in_progress'});
  const svc=routineService(db);
  await db.insert(routines).values({id:ROUTINE,companyId:COMPANY,title:'Board sweep',description:'Original description.  \n',assigneeAgentId:MARIN,
    projectId,responsibleUserId:RILEY,status:'active',concurrencyPolicy:'coalesce_if_active',catchUpPolicy:'skip_missed',activityGatePolicy:'always'});
  await svc.createTrigger(ROUTINE,{kind:'schedule',cronExpression:'0 8-20 * * *',timezone:'America/Chicago'},
    {userId:RILEY,agentId:null,runId:null});
  const addition=await readFile(join(ROOT!,'config/hpt-relay-routine.md'));
  const digest=createHash('sha256').update(addition).digest('hex');
  const runId=randomUUID();let action='append',loss=false,conflict=false,patches=0;
  await db.insert(heartbeatRuns).values({id:runId,companyId:COMPANY,agentId:MARIN,status:'running',invocationSource:'assignment',contextSnapshot:{issueId:ISSUE}});
  const marker=()=> 'hpt-routine-change: '+JSON.stringify({action,additionSha256:digest,decisionRevisionId:revision,
    executorAgentId:MARIN,head,issueId:ISSUE,routineId:ROUTINE,schema:'hpt.routine-change.v1'});
  const app=express();app.use(express.json());
  app.use((req,_res,next)=>{const id=req.header('Authorization')==='Bearer fixture-keely'?KEELY:MARIN;
    (req as any).actor={type:'agent',agentId:id,companyId:COMPANY,runId,source:'fixture'};next();});
  app.get('/api/agents/me',(_req,res)=>res.json({id:MARIN,companyId:COMPANY,role:'ceo'}));
  app.get('/api/heartbeat-runs/:id',(_req,res)=>res.json({id:runId,companyId:COMPANY,agentId:MARIN,status:'running',contextSnapshot:{issueId:ISSUE}}));
  app.get('/api/issues/:id/interactions',(_req,res)=>res.json([{id:'go',issueId:ISSUE,companyId:COMPANY,kind:'request_confirmation',status:'accepted',
    effectiveResolverPolicy:'human_only',resolvedByUserId:RILEY,result:{outcome:'accepted'},payload:{detailsMarkdown:marker()}}]));
  app.use(async(req,res,next)=>{
    if(req.method==='PATCH'&&req.path==='/api/routines/'+ROUTINE){
      patches++;
      if(conflict){conflict=false;const row=await svc.get(ROUTINE);await svc.update(ROUTINE,{description:row!.description+'Concurrent text.'},
        {agentId:MARIN,userId:null,runId});}
      if(loss){loss=false;const original=res.json.bind(res);res.json=((_body:any)=>{res.status(503);return original({error:'injected lost response after native commit'});}) as any;}
    }
    next();
  });
  app.use('/api',routineRoutes(db));app.use(errorHandler);
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));
  const address=server.address() as any;const directory=await mkdtemp(join(tmpdir(),'hpt-routine-client-'));
  const run=async(file='install.json')=>{
    try {const p=await exec('/usr/bin/python3',[join(ROOT!,'hermes/tests/hpt_routine_client.py'),action,'--approval','go','--head',head,
      '--decision-revision',revision,'--receipt',join(directory,file),'--commit'],{timeout:15000,env:{...process.env,
      PYTHONDONTWRITEBYTECODE:'1',PAPERCLIP_API_URL:`http://127.0.0.1:${address.port}`,PAPERCLIP_API_KEY:'fixture-marin',
      PAPERCLIP_AGENT_ID:MARIN,PAPERCLIP_COMPANY_ID:COMPANY,PAPERCLIP_RUN_ID:runId}});
      return {code:0,stdout:p.stdout,stderr:p.stderr};}
    catch(e:any){return {code:e.code,stdout:e.stdout,stderr:e.stderr};}
  };
  return {svc,run,app,directory,runId,get patches(){return patches;},setAction(x:string){action=x;},lose(){loss=true;},race(){conflict=true;},
    async close(){await new Promise<void>(r=>server.close(()=>r()));await rm(directory,{recursive:true,force:true});}};
}
describe('HPT owner-only revisioned routine installer',()=>{
  it('appends exact reviewed text and removes only that block after an unrelated edit',async()=>{
    const f=await fixture();try{
      const before=await f.svc.getDetail(ROUTINE);const p=await f.run();expect(p.code,p.stderr).toBe(0);expect(JSON.parse(p.stdout).state).toBe('verified');
      const after=await f.svc.getDetail(ROUTINE);expect(after!.description).toContain(before!.description);
      for(const k of ['title','assigneeAgentId','projectId','status','variables','env','concurrencyPolicy','catchUpPolicy','activityGatePolicy','activityGateScope'])
        expect((after as any)[k]).toEqual((before as any)[k]);
      expect(after!.triggers).toEqual(before!.triggers);expect(f.patches).toBe(1);
      await f.svc.update(ROUTINE,{description:after!.description+'\nLater separate note.'},{agentId:MARIN,userId:null,runId:f.runId});
      f.setAction('remove');const undo=await f.run('undo.json');expect(undo.code,undo.stderr).toBe(0);
      expect((await f.svc.get(ROUTINE))!.description).toBe(before!.description+'\nLater separate note.');expect(f.patches).toBe(2);
    }finally{await f.close();}
  },30000);
  it('adopts a committed PATCH with lost HTTP reply without writing twice',async()=>{
    const f=await fixture();try{f.lose();const p=await f.run();expect(p.code,p.stderr).toBe(0);
      expect((await f.run()).code).toBe(0);expect(f.patches).toBe(1);
    }finally{await f.close();}
  },30000);
  it('retains a revision conflict and never overwrites the concurrent native update',async()=>{
    const f=await fixture();try{f.race();const p=await f.run();expect(p.code).not.toBe(0);
      expect((await f.svc.get(ROUTINE))!.description).toContain('Concurrent text.');expect(f.patches).toBe(1);
      expect((await f.run()).code).not.toBe(0);expect(f.patches).toBe(1);
    }finally{await f.close();}
  },30000);
  it('the actual native route refuses Keely without borrowing Marin authority',async()=>{
    const f=await fixture();try{const row=await f.svc.get(ROUTINE);
      const r=await request(f.app).patch('/api/routines/'+ROUTINE).set('Authorization','Bearer fixture-keely').send({description:'forbidden',baseRevisionId:row!.latestRevisionId});
      expect(r.status).toBe(403);expect((await f.svc.get(ROUTINE))!.description).toBe(row!.description);
    }finally{await f.close();}
  });
});
