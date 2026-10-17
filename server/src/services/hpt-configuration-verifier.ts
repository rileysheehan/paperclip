// Private HPT-scoped comparison. No expected values accepted from the caller.
// Stored values and their hashes never leave this native read-only transaction.
import {createHash} from 'node:crypto';
import type {Request} from 'express';
import {and,eq,sql} from 'drizzle-orm';
import {agents,heartbeatRuns,issueThreadInteractions,type Db} from '@paperclipai/db';
import {z} from 'zod';
import {badRequest,forbidden} from '../errors.js';
import {HPT_CONFIGURATION_EXPECTED as EXPECTED} from './hpt-configuration-expected.js';
const COMPANY='e6cb5cb2-d8a5-4904-bbb9-2f3ef231ea96',MARIN='1b9aba8c-8dd8-4320-8242-634780750346';
const ISSUE='229729a5-b43d-4993-b942-2be944c989cf',RILEY='jwEU6vknTwIXaP1IBOhH6Erp6oqNYGjk';
const PHASES=['baseline','post','real-run','reverse-baseline','reverse-post','reverse-real-run'] as const;
function canonical(v:unknown):string {
 if(v===null||typeof v!=='object')return JSON.stringify(v);
 if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';
 return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical((v as Record<string,unknown>)[k])).join(',')+'}';
}
function digest(v:unknown){return createHash('sha256').update(canonical(v)).digest('hex');}
const CONTRACT=digest(EXPECTED);
const input=z.object({approvalId:z.string().uuid(),decisionRevisionId:z.string().uuid(),head:z.string().regex(/^[a-f0-9]{40}$/),
 phase:z.enum(PHASES),expectedContractSha256:z.literal(CONTRACT),executorRunId:z.string().uuid(),phaseInteractionId:z.string().uuid()}).strict();
function object(v:unknown):Record<string,any>|null {return v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;}
function same(v:unknown,hash:string){return v!==undefined&&digest(v)===hash;}
function compare(rows:any[]):boolean {
 if(rows.length<EXPECTED.agents.length||rows.length>32)return false;
 const byName=new Map<string,any>(),byId=new Map<string,any>();
 for(const row of rows){
  if(row.companyId!==COMPANY||typeof row.name!=='string'||byName.has(row.name.toLowerCase())||byId.has(row.id))return false;
  byName.set(row.name.toLowerCase(),row);byId.set(row.id,row);
 }
 let equal=true;
 for(const want of EXPECTED.agents){
  const row=byName.get(want.name);if(!row){equal=false;continue;}
  const cfg=object(row.adapterConfig),hb=object(object(row.runtimeConfig)?.heartbeat);
  if(!cfg||!hb){equal=false;continue;}
  equal=(row.adapterType===want.adapterType)&&equal;
  // Compare every original declared field; env is the entire binding dictionary,
  // not a chosen key or one-way subset. A fixed expected hash is not a secret oracle.
  for(const [key,hash] of Object.entries(want.config))equal=same(cfg[key],hash)&&equal;
  if(!('extraArgs' in want.config))equal=(cfg.extraArgs==null||canonical(cfg.extraArgs)==='[]'||canonical(cfg.extraArgs)==='{}')&&equal;
  for(const [key,hash] of Object.entries(want.heartbeat))equal=same(hb[key],hash)&&equal;
  equal=(object(row.permissions)?.canCreateAgents===false)&&equal;
  const boss=row.reportsTo?byId.get(row.reportsTo)?.name?.toLowerCase():null;
  equal=(boss===want.reportsTo)&&equal;
  if(want.palette&&row.appearance!=null)equal=(object(row.appearance)?.paletteId===want.palette)&&equal;
 }
 return equal;
}
export async function hptConfigurationEquality(db:Db,req:Request){
 // The caller invokes the UNCHANGED native configuration-read gate first.
 const parsed=input.safeParse(req.body);if(!parsed.success)throw badRequest('HPT comparison request invalid');
 const body=parsed.data;
 if(req.params.companyId!==COMPANY||req.actor.type!=='agent'||req.actor.source!=='agent_jwt'||req.actor.agentId!==MARIN||
    req.actor.companyId!==COMPANY||req.actor.runId!==body.executorRunId||req.header('X-Paperclip-Run-Id')!==body.executorRunId||req.actor.keyScope?.kind==='task_bridge'||req.actor.keyScope?.kind==='skill_test')
   throw forbidden('HPT comparison requires the exact own Marin run');
 return db.transaction(async tx=>{
  await tx.execute(sql`set transaction read only`);
  const [run]=await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id,body.executorRunId),eq(heartbeatRuns.companyId,COMPANY)));
  if(!run||run.agentId!==MARIN||run.status!=='running'||object(run.contextSnapshot)?.issueId!==ISSUE)
    throw forbidden('HPT comparison current-run lineage differs');
  const [card]=await tx.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.id,body.approvalId),eq(issueThreadInteractions.companyId,COMPANY)));
  const marker='hpt-configuration-equality: '+canonical({schema:'hpt.configuration-go.v1',head:body.head,
   decisionRevisionId:body.decisionRevisionId,expectedContractSha256:CONTRACT,issueId:ISSUE,executorAgentId:MARIN,phases:PHASES});
  const payload=object(card?.payload),target=payload?.target,result=object(card?.result);
  if(!card||card.issueId!==ISSUE||card.kind!=='request_confirmation'||card.status!=='accepted'||card.effectiveResolverPolicy!=='human_only'||
     card.resolvedByUserId!==RILEY||card.resolvedByAgentId||result?.outcome!=='accepted'||
     canonical(target)!==canonical({type:'issue_document',issueId:ISSUE,key:'plan',revisionId:body.decisionRevisionId})||
     typeof payload?.detailsMarkdown!=='string'||payload.detailsMarkdown.split('\n').filter((x:string)=>x===marker).length!==1)
    throw forbidden('HPT comparison exact human action differs');
  // The existing addressed-interaction wake supplies these native context fields
  // (routes/issues.ts interaction creation), not a client-invented run label.
  const snapshot=object(run.contextSnapshot);
  const [phaseCard]=await tx.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.id,body.phaseInteractionId),eq(issueThreadInteractions.companyId,COMPANY)));
  const phasePayload=object(phaseCard?.payload);
  const phaseMarker='hpt-configuration-phase: '+canonical({approvalId:body.approvalId,decisionRevisionId:body.decisionRevisionId,
   head:body.head,phase:body.phase,expectedContractSha256:CONTRACT});
  if(!phaseCard||phaseCard.issueId!==ISSUE||phaseCard.kind!=='request_confirmation'||phaseCard.status!=='pending'||
     phaseCard.createdByAgentId!=='40f72ae0-96bf-47c0-a67d-dcf8e43f99b1'||phaseCard.createdByUserId||phaseCard.addresseeAgentId!==MARIN||
     phaseCard.addresseeUserId||snapshot?.source!=='issue.interaction.created'||snapshot?.interactionId!==phaseCard.id||
     snapshot?.sourceRunId!==phaseCard.sourceRunId||typeof phasePayload?.detailsMarkdown!=='string'||
     phasePayload.detailsMarkdown.split('\n').filter((x:string)=>x===phaseMarker).length!==1)
    throw forbidden('HPT comparison phase request differs');
  const [origin]=await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id,phaseCard.sourceRunId!),eq(heartbeatRuns.companyId,COMPANY)));
  if(!origin||origin.agentId!=='40f72ae0-96bf-47c0-a67d-dcf8e43f99b1'||object(origin.contextSnapshot)?.issueId!==ISSUE)
    throw forbidden('HPT comparison phase origin differs');
  // Bound selected rows before their protected fields are read; no secret resolution.
  const identities=await tx.select({id:agents.id}).from(agents).where(eq(agents.companyId,COMPANY)).limit(33);
  if(identities.length>32)throw badRequest('HPT comparison source cap exceeded');
  const rows=await tx.select().from(agents).where(eq(agents.companyId,COMPANY)).limit(33);
  if(Buffer.byteLength(JSON.stringify(rows))>512000)throw badRequest('HPT comparison source cap exceeded');
  return {schema:'hpt.configuration-equality.v1',companyId:COMPANY,issueId:ISSUE,executorAgentId:MARIN,executorRunId:run.id,
   approvalId:body.approvalId,phaseInteractionId:phaseCard.id,sourceRunId:origin.id,decisionRevisionId:body.decisionRevisionId,head:body.head,phase:body.phase,
   expectedContractSha256:CONTRACT,configurationEqual:compare(rows),observedAt:new Date().toISOString(),
   coverage:{storedAgentConfiguration:true,instructionFiles:false,companyPolicy:false,projects:false,localSettingsFiles:false},
   phaseOrderVerified:false,fullVerifierComplete:false,readyForNextStep:false,installationCertified:false};
 },{isolationLevel:'repeatable read',accessMode:'read only'});
}
