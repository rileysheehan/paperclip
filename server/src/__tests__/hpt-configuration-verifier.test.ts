// Offline production agent route + authorization + disposable PostgreSQL.
// Only HTTP authentication and an accepted human action are fixture inputs.
// No live read/write, model, borrowed credential, or installed endpoint claim.
import {randomUUID, createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import express from 'express';
import request from 'supertest';
import {execFileSync} from 'node:child_process';
import {sql,eq} from 'drizzle-orm';
import {afterAll,afterEach,beforeAll,describe,it,expect} from 'vitest';
import {createDb,agents,companies,companyMemberships,principalPermissionGrants,issues,heartbeatRuns,issueThreadInteractions} from '@paperclipai/db';
import {agentRoutes} from '../routes/agents.js';
import {errorHandler} from '../middleware/error-handler.js';
import {getEmbeddedPostgresTestSupport,startEmbeddedPostgresTestDatabase} from './helpers/embedded-postgres.js';
import {HPT_CONFIGURATION_EXPECTED as EXPECTED} from '../services/hpt-configuration-expected.js';
const COMPANY='e6cb5cb2-d8a5-4904-bbb9-2f3ef231ea96',MARIN='1b9aba8c-8dd8-4320-8242-634780750346',KEELY='40f72ae0-96bf-47c0-a67d-dcf8e43f99b1';
const ISSUE='229729a5-b43d-4993-b942-2be944c989cf',RILEY='jwEU6vknTwIXaP1IBOhH6Erp6oqNYGjk';
const root=process.env.HPT_AGENTS_ROOT;if(!root)throw Error('HPT_AGENTS_ROOT required');
function canon(v:any):string {if(v===null||typeof v!=='object')return JSON.stringify(v);if(Array.isArray(v))return '['+v.map(canon).join(',')+']';return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}';}
const contract=createHash('sha256').update(canon(EXPECTED)).digest('hex');
const support=await getEmbeddedPostgresTestSupport();if(!support.supported)throw Error('Disposable PostgreSQL required: '+support.reason);
let temp:Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>,db:ReturnType<typeof createDb>;
beforeAll(async()=>{temp=await startEmbeddedPostgresTestDatabase('hpt-configuration-');db=createDb(temp.connectionString);},30000);
afterEach(async()=>{await db.execute(sql`set client_min_messages to warning`);await db.execute(sql`truncate table companies cascade`);});
afterAll(async()=>{await temp?.cleanup();});
async function world(){
 const raw=await readFile(join(root!,'paperclip/company/.paperclip.yaml'),'utf8');
 expect(createHash('sha256').update(raw).digest('hex')).toBe(EXPECTED.renderedSha256);
 const {ext,spec}=JSON.parse(execFileSync('/Users/rileysheehan/.hermes/hermes-agent/venv/bin/python',
   [join(root!,'paperclip/hpt-install/config_fixture.py'),root!],{encoding:'utf8',env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}}));
 const ids=Object.fromEntries(Object.keys(ext).map(k=>[k,k==='marin'?MARIN:k==='keely'?KEELY:randomUUID()]));
 await db.insert(companies).values({id:COMPANY,name:'Isolated comparison',issuePrefix:'HPT'});
 for(const [slug,w] of Object.entries(ext) as any)await db.insert(agents).values({id:ids[slug],companyId:COMPANY,name:spec[slug].name,
   adapterType:w.adapter.type,adapterConfig:w.adapter.config,runtimeConfig:{heartbeat:w.runtime.heartbeat},permissions:{canCreateAgents:false},role:slug==='marin'?'ceo':'engineer'});
 for(const slug of Object.keys(ext))if(spec[slug].reportsTo)await db.update(agents).set({reportsTo:ids[spec[slug].reportsTo]}).where(eq(agents.id,ids[slug]));
 for(const id of [MARIN,KEELY])await db.insert(companyMemberships).values({companyId:COMPANY,principalType:'agent',principalId:id,status:'active',membershipRole:'member'});
 await db.insert(principalPermissionGrants).values({companyId:COMPANY,principalType:'agent',principalId:MARIN,permissionKey:'agents:suggest-changes'});
 await db.insert(issues).values({id:ISSUE,companyId:COMPANY,title:'Isolated preparation',status:'in_progress',assigneeAgentId:KEELY});
 const run=randomUUID(),sourceRun=randomUUID(),phaseInteraction=randomUUID(),approval=randomUUID(),revision=randomUUID(),head='a'.repeat(40);
 await db.insert(heartbeatRuns).values({id:sourceRun,agentId:KEELY,companyId:COMPANY,status:'succeeded',contextSnapshot:{issueId:ISSUE}});
 await db.insert(heartbeatRuns).values({id:run,agentId:MARIN,companyId:COMPANY,status:'running',contextSnapshot:{issueId:ISSUE,
   interactionId:phaseInteraction,sourceRunId:sourceRun,source:'issue.interaction.created'}});
 const phases=['baseline','post','real-run','reverse-baseline','reverse-post','reverse-real-run'];
 const marker='hpt-configuration-equality: '+canon({schema:'hpt.configuration-go.v1',head,decisionRevisionId:revision,expectedContractSha256:contract,
   issueId:ISSUE,executorAgentId:MARIN,phases});
 await db.insert(issueThreadInteractions).values({id:approval,companyId:COMPANY,issueId:ISSUE,kind:'request_confirmation',status:'accepted',
   effectiveResolverPolicy:'human_only',resolvedByUserId:RILEY,result:{outcome:'accepted',version:1},payload:{version:1,prompt:'Fixture only',detailsMarkdown:marker,
   target:{type:'issue_document',issueId:ISSUE,key:'plan',revisionId:revision}}});
 const actor:any={type:'agent',source:'agent_jwt',agentId:MARIN,companyId:COMPANY,runId:run};
 const body:any={approvalId:approval,decisionRevisionId:revision,head,phase:'baseline',expectedContractSha256:contract,executorRunId:run,phaseInteractionId:phaseInteraction};
 // The request marker omits IDs assigned only by native creation/admission.
 const phaseScope={approvalId:approval,decisionRevisionId:revision,head,phase:'baseline',expectedContractSha256:contract};
 await db.insert(issueThreadInteractions).values({id:phaseInteraction,companyId:COMPANY,issueId:ISSUE,kind:'request_confirmation',status:'pending',
   createdByAgentId:KEELY,sourceRunId:sourceRun,addresseeAgentId:MARIN,payload:{version:1,prompt:'Fixture phase only',
     detailsMarkdown:'hpt-configuration-phase: '+canon(phaseScope)}});
 const app=express();app.use(express.json());app.use((req,_res,next)=>{req.actor=actor;next();});app.use('/api',agentRoutes(db));app.use(errorHandler);
 const path='/api/companies/'+COMPANY+'/hpt-configuration-equality';
 return {app,actor,body,ids,approval,run,path,marker,request:()=>request(app).post(path).set('X-Paperclip-Run-Id',actor.runId).send(body)};
}
describe('HPT fixed non-disclosing configuration comparison',()=>{
 it('current authorized projection is redacted, not an equality proof',async()=>{
   const w=await world();const r=await request(w.app).get('/api/companies/'+COMPANY+'/agent-configurations');expect(r.status).toBe(200);
   const protectedRows=r.body.filter((a:any)=>a.adapterConfig.env);expect(protectedRows).toHaveLength(5);
   for(const a of protectedRows){expect(Object.keys(a.adapterConfig.env)).toHaveLength(35);expect(new Set(Object.values(a.adapterConfig.env).map((b:any)=>b.value))).toEqual(new Set(['***REDACTED***']));}
 });
 it('cannot relabel the exact baseline request as another allowed phase',async()=>{
   const w=await world();w.body.phase='post';const r=await w.request();expect(r.status).toBe(403);
   expect(r.body.error).toBe('HPT comparison phase request differs');
 });
 it.each(['missing-value','changed-protected','extra-binding','malformed-binding','changed-command','changed-heartbeat','changed-permission','changed-boss','missing-agent','duplicate-name'])
   ('retains complete comparison for %s without disclosing stored data',async(kind)=>{
    const w=await world();const rows=await db.select().from(agents).where(eq(agents.companyId,COMPANY));
    const row=rows.find(a=>(a.adapterConfig as any).env)!;const config=structuredClone(row.adapterConfig) as any;
    const secret='PRIVATE-fixture-value-never-returned';const key=Object.keys(config.env)[0];
    if(kind==='missing-value')delete config.env[key];
    if(kind==='changed-protected')config.env[key]={type:'plain',value:secret};
    if(kind==='extra-binding')config.env.EXTRA_FIXTURE={type:'plain',value:secret};
    if(kind==='malformed-binding')config.env[key]={type:'plain'};
    if(kind==='changed-command')config.command='fixture-command-drift';
    if(['missing-value','changed-protected','extra-binding','malformed-binding','changed-command'].includes(kind))
      await db.update(agents).set({adapterConfig:config}).where(eq(agents.id,row.id));
    if(kind==='changed-heartbeat')await db.update(agents).set({runtimeConfig:{heartbeat:{fixtureDrift:true}}}).where(eq(agents.id,row.id));
    if(kind==='changed-permission')await db.update(agents).set({permissions:{canCreateAgents:true}}).where(eq(agents.id,row.id));
    if(kind==='changed-boss')await db.update(agents).set({reportsTo:null}).where(eq(agents.id,row.id));
    if(kind==='missing-agent')await db.update(agents).set({name:'unexpected-fixture'}).where(eq(agents.id,row.id));
    if(kind==='duplicate-name')await db.update(agents).set({name:'Marin'}).where(eq(agents.id,row.id));
    const r=await w.request();expect(r.status).toBe(200);expect(r.body.configurationEqual).toBe(false);
    expect(JSON.stringify(r.body)).not.toContain(secret);expect(r.body.readyForNextStep).toBe(false);
   });
 it.each(['expected-values','partial','extra-field','wrong-contract','bad-head','bad-phase','bad-id'])
   ('rejects %s input instead of becoming a comparison oracle',async(kind)=>{
    const w=await world();
    if(kind==='expected-values')w.body.expected={env:{PROBE:'guessed-value'}};
    if(kind==='partial')delete w.body.expectedContractSha256;
    if(kind==='extra-field')w.body.targetAgentId=w.ids.keely;
    if(kind==='wrong-contract')w.body.expectedContractSha256='b'.repeat(64);
    if(kind==='bad-head')w.body.head='main';
    if(kind==='bad-phase')w.body.phase='arbitrary';
    if(kind==='bad-id')w.body.executorRunId='x';
    const r=await w.request();expect(r.status).toBe(400);expect(r.body.error).toBe('HPT comparison request invalid');
    expect(JSON.stringify(r.body)).not.toContain('guessed-value');
   });
 it('preserves Keely native configuration-read denial',async()=>{
   const w=await world();w.actor.agentId=KEELY;const r=await w.request();expect(r.status).toBe(403);
   expect(r.body.error).toContain('Missing permission');
 });
 it('preserves the existing grant gate for Marin instead of using his name as authority',async()=>{
   const w=await world();await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId,MARIN));
   const r=await w.request();expect(r.status).toBe(403);expect(r.body.error).toContain('Missing permission');
 });
 it.each(['wrong-company','wrong-agent-granted','agent-key','wrong-run','header-mismatch'])
   ('rejects %s at the authenticated executor boundary',async(kind)=>{
    const w=await world();
    if(kind==='wrong-company')w.actor.companyId=randomUUID();
    if(kind==='wrong-agent-granted'){
      await db.insert(principalPermissionGrants).values({companyId:COMPANY,principalType:'agent',principalId:KEELY,permissionKey:'agents:suggest-changes'});
      w.actor.agentId=KEELY;
    }
    if(kind==='agent-key')w.actor.source='agent_key';
    if(kind==='wrong-run')w.body.executorRunId=randomUUID();
    const r=kind==='header-mismatch'?await request(w.app).post(w.path).set('X-Paperclip-Run-Id',randomUUID()).send(w.body):await w.request();
    expect(r.status).toBe(403);
   });
 it.each(['wrong-issue','wrong-native-agent','finished','absent'])('rejects %s current native run',async(kind)=>{
    const w=await world();
    if(kind==='wrong-issue')await db.update(heartbeatRuns).set({contextSnapshot:{issueId:randomUUID()}}).where(eq(heartbeatRuns.id,w.run));
    if(kind==='wrong-native-agent')await db.update(heartbeatRuns).set({agentId:KEELY}).where(eq(heartbeatRuns.id,w.run));
    if(kind==='finished')await db.update(heartbeatRuns).set({status:'succeeded'}).where(eq(heartbeatRuns.id,w.run));
    if(kind==='absent')await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id,w.run));
    const r=await w.request();expect(r.status).toBe(403);expect(r.body.error).toBe('HPT comparison current-run lineage differs');
 });
 it.each(['wrong-head','wrong-revision','rejected','open-audience','agent-resolved','wrong-user','wrong-card-issue'])
   ('rejects %s human action',async(kind)=>{
    const w=await world();const patch:any={};
    if(kind==='wrong-head')w.body.head='b'.repeat(40);
    if(kind==='wrong-revision')w.body.decisionRevisionId=randomUUID();
    if(kind==='rejected')patch.status='rejected';
    if(kind==='open-audience')patch.effectiveResolverPolicy='anyone';
    if(kind==='agent-resolved')patch.resolvedByAgentId=KEELY;
    if(kind==='wrong-user')patch.resolvedByUserId='another-fixture-user';
    if(kind==='wrong-card-issue'){
      const id=randomUUID();await db.insert(issues).values({id,companyId:COMPANY,title:'Other fixture'});patch.issueId=id;
    }
    if(Object.keys(patch).length)await db.update(issueThreadInteractions).set(patch).where(eq(issueThreadInteractions.id,w.approval));
    const r=await w.request();expect(r.status).toBe(403);expect(r.body.error).toBe('HPT comparison exact human action differs');
 });
 it.each(['wrong-request','wrong-addressee','resolved-request','wrong-origin','different-native-source','wrong-origin-run-issue'])
   ('rejects %s phase lineage',async(kind)=>{
    const w=await world();const id=w.body.phaseInteractionId;const patch:any={};
    if(kind==='wrong-request')w.body.phaseInteractionId=randomUUID();
    if(kind==='wrong-addressee')patch.addresseeAgentId=KEELY;
    if(kind==='resolved-request')patch.status='accepted';
    if(kind==='wrong-origin')patch.createdByAgentId=MARIN;
    if(kind==='different-native-source')await db.update(heartbeatRuns).set({contextSnapshot:{issueId:ISSUE,interactionId:id,sourceRunId:randomUUID(),source:'issue.interaction.created'}}).where(eq(heartbeatRuns.id,w.run));
    if(Object.keys(patch).length)await db.update(issueThreadInteractions).set(patch).where(eq(issueThreadInteractions.id,id));
    if(kind==='wrong-origin-run-issue'){
      const [card]=await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id,id));
      await db.update(heartbeatRuns).set({contextSnapshot:{issueId:randomUUID()}}).where(eq(heartbeatRuns.id,card.sourceRunId!));
    }
    const r=await w.request();expect(r.status).toBe(403);expect(r.body.error).toBe(kind==='wrong-origin-run-issue'?'HPT comparison phase origin differs':'HPT comparison phase request differs');
 });
 it.each(['row-cap','byte-cap'])('refuses %s without returning protected rows',async(kind)=>{
   const w=await world();
   if(kind==='row-cap')for(let n=0;n<18;n++)await db.insert(agents).values({companyId:COMPANY,name:'extra-'+n,adapterConfig:{},runtimeConfig:{}});
   else await db.update(agents).set({adapterConfig:{oversized:'x'.repeat(512001)}}).where(eq(agents.id,KEELY));
   const r=await w.request();expect(r.status).toBe(400);expect(r.body.error).toBe('HPT comparison source cap exceeded');
   expect(r.body).not.toHaveProperty('agents');
 });
 it('makes no domain writes and returns only the fixed non-disclosing receipt shape',async()=>{
   const w=await world();
   const snapshot=async()=>{
    const tables=['agents','companies','principal_permission_grants','company_memberships','issues','heartbeat_runs','issue_thread_interactions','activity_log','secret_access_events'];
    const out:any={};for(const t of tables)out[t]=await db.execute(sql.raw('select * from '+t+' order by 1'));return canon(out);
   };
   const before=await snapshot(),r=await w.request();expect(r.status).toBe(200);expect(await snapshot()).toBe(before);
   expect(Object.keys(r.body).sort()).toEqual(['schema','companyId','issueId','executorAgentId','executorRunId','approvalId','phaseInteractionId','sourceRunId',
    'decisionRevisionId','head','phase','expectedContractSha256','configurationEqual','observedAt','coverage','phaseOrderVerified','fullVerifierComplete','readyForNextStep','installationCertified'].sort());
   expect(r.headers['cache-control']).toBe('no-store');expect(r.body.phaseOrderVerified).toBe(false);
 });
 it('compares the complete pinned configuration without returning stored values or claiming installation',async()=>{
   const w=await world();const r=await w.request();expect(r.status).toBe(200);
   expect(r.body).toMatchObject({configurationEqual:true,expectedContractSha256:contract,executorRunId:w.run,phase:'baseline',head:w.body.head,
     fullVerifierComplete:false,readyForNextStep:false,installationCertified:false});
   expect(r.body).not.toHaveProperty('agents');expect(r.body).not.toHaveProperty('adapterConfig');
 });
});
