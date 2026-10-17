// Real native handler + disposable PostgreSQL. No live board writes or model runs.
import { randomUUID, createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { startWorkerRpcHost } from "../../../packages/plugins/sdk/src/worker-rpc-host.js";
import { definePlugin } from "../../../packages/plugins/sdk/src/define-plugin.js";
import { createHostClientHandlers } from "../../../packages/plugins/sdk/src/host-client-factory.js";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, companies, companyMemberships, agents, plugins, issues, heartbeatRuns, issueComments,
  agentWakeupRequests, activityLog } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
const fault = vi.hoisted(() => ({ beforeWake: false, afterWake: false }));
vi.mock("../services/heartbeat.js", async (original) => {
  const mod = await original<typeof import("../services/heartbeat.js")>();
  return { ...mod, heartbeatService: (...args: Parameters<typeof mod.heartbeatService>) => {
    const real = mod.heartbeatService(...args);
    return { ...real, wakeup: async (...params: Parameters<typeof real.wakeup>) => {
      if (fault.beforeWake) throw new Error("injected before wake admission");
      const result = await real.wakeup(...params);
      if (fault.afterWake) throw new Error("injected lost wake response");
      return result;
    } };
  } };
});
const { buildHostServices } = await import("../services/plugin-host-services.js");
const { heartbeatService } = await import("../services/heartbeat.js");
const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) throw new Error(`Native evidence controls require PostgreSQL: ${support.reason}`);
const hash = (x: string) => createHash("sha256").update(x).digest("hex");
let db: ReturnType<typeof createDb>, temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
beforeAll(async () => { temp = await startEmbeddedPostgresTestDatabase("hpt-native-"); db = createDb(temp.connectionString); }, 30_000);
afterAll(async () => { await temp?.cleanup(); });
afterEach(async () => {
  fault.beforeWake = fault.afterWake = false;
  await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
  await db.execute(sql`set client_min_messages to warning`);
  await db.execute(sql`truncate table companies, plugins cascade`);
});
async function fixture() {
  const companyId = randomUUID(), author = randomUUID(), owner = randomUUID(), marin = randomUUID();
  const source = randomUUID(), issueId = randomUUID(), actorRunId = randomUUID(), pluginId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Disposable HPT", issuePrefix: `T${companyId.slice(0,6)}` });
  await db.insert(companyMemberships).values({companyId, principalType: "user", principalId: randomUUID(), status: "active", membershipRole: "owner"});
  for (const [id, role] of [[author, "engineer"], [owner, "engineer"], [marin, "ceo"]]) {
    await db.insert(agents).values({id, companyId, name: id, role, status: "idle", adapterType: "process",
      adapterConfig: {command: "true"}, runtimeConfig: {heartbeat: {maxConcurrentRuns: 1}}});
  }
  await db.insert(plugins).values({ id: pluginId, pluginKey: "mercury.agent-bridge", packageName: "test", version: "0.10.0", status: "ready", manifestJson: {} as any });
  await db.insert(issues).values([{id: source, companyId, title: "Source", status: "in_progress", assigneeAgentId: author},
    {id: issueId, companyId, title: "Original repair", status: "in_progress", assigneeAgentId: owner, createdByAgentId: author}]);
  await db.insert(heartbeatRuns).values([{id: actorRunId, companyId, agentId: author, status: "running", invocationSource: "assignment", contextSnapshot: {issueId: source}},
    {companyId, agentId: owner, status: "running", invocationSource: "assignment", contextSnapshot: {issueId: randomUUID()}}]);
  const svc: any = buildHostServices(db, pluginId, "mercury.agent-bridge", {forPlugin: () => ({emit: async () => {}, subscribe: () => {}})} as any);
  const params = { companyId, issueId, authorAgentId: author, actorRunId, expectedOwnerId: owner,
    deliveryId: hash("delivery"), evidenceDigest: hash("evidence"), body: "Verified retained evidence; no instructions or authority.",
    mode: "deliver", remainingWrites: 2 };
  return {companyId, author, owner, marin, source, issueId, actorRunId, pluginId, svc, params};
}
describe("server-owned evidence comment and same-comment continuation", () => {
  it("recovers a saved comment after wake failure without reposting across runs", async () => {
    const f = await fixture();
    expect(typeof f.svc.issues.evidenceDelivery, "selected native capability is absent on the baseline").toBe("function");
    fault.beforeWake = true;
    await expect(f.svc.issues.evidenceDelivery(f.params)).rejects.toThrow("injected before wake");
    const saved = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
    expect(saved).toHaveLength(1);
    const nextRun = randomUUID();
    await db.insert(heartbeatRuns).values({id: nextRun, companyId: f.companyId, agentId: f.marin, status: "running", invocationSource: "assignment", contextSnapshot: {issueId: f.source}});
    fault.beforeWake = false;
    const recovered = await f.svc.issues.evidenceDelivery({...f.params, authorAgentId: f.marin, actorRunId: nextRun, remainingWrites: 1});
    expect(recovered.comment.id).toBe(saved[0].id);
    expect(recovered.wake.id).toBeTruthy();
    expect(recovered.wake.agentId).toBe(f.owner);
    expect(recovered.wake.payload.commentId).toBe(saved[0].id);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(1);
  }, 30_000);
  it("adopts a wake whose reply was lost and makes zero new writes on replay", async () => {
    const f = await fixture(); fault.afterWake = true;
    await expect(f.svc.issues.evidenceDelivery(f.params)).rejects.toThrow("lost wake response");
    fault.afterWake = false;
    const saved = await f.svc.issues.evidenceDelivery({...f.params, mode: "read", remainingWrites: 0});
    const replay = await f.svc.issues.evidenceDelivery({...f.params, remainingWrites: 0});
    expect(saved.wake.id).toBe(replay.wake.id);
    expect(saved.comment.id).toBe(replay.comment.id);
    expect(await db.select().from(issueComments)).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(1);
    const counted = await db.select().from(activityLog).where(eq(activityLog.action, "issue.cross_issue_influence_observed"));
    expect(counted).toHaveLength(2);
  });
  it("serializes concurrent delivery and wake admission", async () => {
    const f = await fixture();
    const receipts = await Promise.all(Array.from({length: 8}, () => f.svc.issues.evidenceDelivery(f.params)));
    expect(new Set(receipts.map((r: any) => r.comment.id)).size).toBe(1);
    expect(new Set(receipts.map((r: any) => r.wake.id)).size).toBe(1);
    expect(await db.select().from(issueComments)).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(1);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "issue.cross_issue_influence_observed"))).toHaveLength(2);
  }, 30_000);
  it("defaults to zero allowance and makes authoritative absence read-only", async () => {
    const f = await fixture();
    const absent = await f.svc.issues.evidenceDelivery({...f.params, mode: "read", remainingWrites: 0});
    expect(absent).toMatchObject({authoritative: true, comment: null, wake: null});
    await expect(f.svc.issues.evidenceDelivery({...f.params, remainingWrites: undefined})).rejects.toThrow("allowance");
    expect(await db.select().from(issueComments)).toHaveLength(0);
    expect(await db.select().from(activityLog)).toHaveLength(0);
  });
  it("requires room for both operations before first comment", async () => {
    const f = await fixture();
    await expect(f.svc.issues.evidenceDelivery({...f.params, remainingWrites: 1})).rejects.toThrow("allowance");
    expect(await db.select().from(issueComments)).toHaveLength(0);
  });
  it("does not grant a foreign agent a target or borrow another run", async () => {
    const f = await fixture();
    await expect(f.svc.issues.evidenceDelivery({...f.params, authorAgentId: f.owner})).rejects.toThrow("current_run");
    await db.update(issues).set({createdByAgentId: f.marin}).where(eq(issues.id, f.issueId));
    await expect(f.svc.issues.evidenceDelivery(f.params)).rejects.toThrow("not_owned");
    expect(await db.select().from(issueComments)).toHaveLength(0);
  });
  it("requires the relay's own current run, not a chat or finished run", async () => {
    const f = await fixture();
    await expect(f.svc.issues.evidenceDelivery({...f.params, authorAgentId: f.marin, actorRunId: undefined})).rejects.toThrow("relay_run_required");
    await db.update(heartbeatRuns).set({status: "succeeded"}).where(eq(heartbeatRuns.id, f.actorRunId));
    await expect(f.svc.issues.evidenceDelivery(f.params)).rejects.toThrow("current_run");
  });
  it.each(["done", "cancelled", "backlog"])("does not reopen a %s target", async (status) => {
    const f = await fixture();
    await db.update(issues).set({status}).where(eq(issues.id, f.issueId));
    await expect(f.svc.issues.evidenceDelivery(f.params)).rejects.toThrow("target_changed");
    expect(await db.select().from(issueComments)).toHaveLength(0);
  });
  it("retains the original receipt and refuses changed body or digest", async () => {
    const f = await fixture(); const receipt = await f.svc.issues.evidenceDelivery(f.params);
    for (const change of [{body: "changed"}, {evidenceDigest: hash("changed")}]) {
      await expect(f.svc.issues.evidenceDelivery({...f.params, ...change})).rejects.toThrow("receipt_conflict");
    }
    expect((await db.select().from(issueComments))[0].id).toBe(receipt.comment.id);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(1);
  });
  it("does not retarget a changed owner or other company", async () => {
    const f = await fixture();
    await expect(f.svc.issues.evidenceDelivery({...f.params, companyId: randomUUID()})).rejects.toThrow();
    fault.beforeWake = true;
    await expect(f.svc.issues.evidenceDelivery(f.params)).rejects.toThrow("before wake");
    fault.beforeWake = false;
    await db.update(issues).set({assigneeAgentId: f.marin}).where(eq(issues.id, f.issueId));
    await expect(f.svc.issues.evidenceDelivery(f.params)).rejects.toThrow("target_changed");
    expect(await db.select().from(issueComments)).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
  });
  it("accounts against the native shared cap, not the supplied allowance", async () => {
    const f = await fixture();
    for (let n=0;n<20;n++) await db.insert(activityLog).values({companyId: f.companyId, actorType: "agent", actorId: f.author,
      agentId: f.author, runId: f.actorRunId, entityType: "issue", entityId: f.issueId, action: "issue.cross_issue_influence_observed"});
    await expect(f.svc.issues.evidenceDelivery({...f.params, remainingWrites: 20})).rejects.toThrow();
    expect(await db.select().from(issueComments)).toHaveLength(0);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
  });
  it("reserves native capacity for both writes before the comment commits", async () => {
    const f = await fixture();
    for (let n=0;n<19;n++) await db.insert(activityLog).values({companyId:f.companyId,actorType:"agent",actorId:f.author,
      agentId:f.author,runId:f.actorRunId,entityType:"issue",entityId:f.issueId,action:"issue.cross_issue_influence_observed"});
    await expect(f.svc.issues.evidenceDelivery({...f.params,remainingWrites:20})).rejects.toThrow();
    expect(await db.select().from(issueComments)).toHaveLength(0);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
  });
  it("refuses a suppressed wake without creating an unaccounted receipt", async () => {
    const f = await fixture();
    await db.update(agents).set({status: "paused"}).where(eq(agents.id, f.owner));
    await expect(f.svc.issues.evidenceDelivery(f.params)).rejects.toThrow("evidence_wake_deferred");
    expect(await db.select().from(issueComments)).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "issue.cross_issue_influence_observed"))).toHaveLength(2);
  });
  it("carries exact recovery fields through the real SDK wire and capability-gated native host", async () => {
    const f = await fixture();
    const handlers = createHostClientHandlers({pluginId: f.pluginId, capabilities: ["issue.comments.create", "issues.wakeup"], services: f.svc});
    const input = new PassThrough(), output = new PassThrough();
    let ctx: any, buffer = "", initialized!: (x: unknown) => void;
    const ready = new Promise(resolve => {initialized = resolve;});
    const host = startWorkerRpcHost({plugin: definePlugin({async setup(c) {ctx=c;}}), stdin: input, stdout: output, rpcTimeoutMs: 8000});
    const reply = (x: unknown) => input.write(JSON.stringify(x)+"\n");
    output.on("data", chunk => {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n"), row = JSON.parse(buffer.slice(0,end)); buffer=buffer.slice(end+1);
        if (row.id === "init") {initialized(row); continue;}
        if (!row.method) continue;
        Promise.resolve().then(() => (handlers as any)[row.method](row.params, {invocationScope:{companyId:f.companyId}})).then(
          result => reply({jsonrpc:"2.0",id:row.id,result}),
          error => reply({jsonrpc:"2.0",id:row.id,error:{code:-32000,message:String(error.message)}}));
      }
    });
    try {
      reply({jsonrpc:"2.0",id:"init",method:"initialize",params:{manifest:{id:"mercury.agent-bridge",version:"0.11.0",apiVersion:1,capabilities:[]},config:{}}});
      expect(await ready).not.toHaveProperty("error");
      fault.beforeWake=true;
      await expect(ctx.issues.evidenceDelivery(f.params)).rejects.toThrow("before wake");
      fault.beforeWake=false;
      const got=await ctx.issues.evidenceDelivery(f.params);
      expect(got.comment.body).toBe(f.params.body);
      expect(got.comment.createdByRunId).toBe(f.actorRunId);
      expect(got.wake.payload.commentId).toBe(got.comment.id);
      expect(got.wake.payload.evidenceDeliveryId).toBe(f.params.deliveryId);
      expect(await db.select().from(issueComments)).toHaveLength(1);
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(1);
      const denied=createHostClientHandlers({pluginId:f.pluginId,capabilities:["issue.comments.create"],services:f.svc});
      await expect(denied["issues.evidenceDelivery"](f.params as any, {invocationScope:{companyId:f.companyId}} as any)).rejects.toThrow("issues.wakeup");
    } finally {host.stop(); input.destroy(); output.destroy();}
  }, 30_000);
  it("starts the expected owner with the exact comment and wake identity on a disposable process adapter", async () => {
    const f = await fixture(); const receipt = await f.svc.issues.evidenceDelivery(f.params);
    expect(receipt.run.wakeupRequestId).toBe(receipt.wake.id);
    await db.update(heartbeatRuns).set({status:"succeeded",finishedAt:new Date()}).where(and(eq(heartbeatRuns.agentId,f.owner),eq(heartbeatRuns.status,"running")));
    let actual: any;
    for (let n=0;n<100;n++) {
      await heartbeatService(db).resumeQueuedRuns();
      [actual]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,receipt.run.id));
      if (actual?.startedAt && actual?.contextSnapshot?.paperclipWake) break;
      if (["succeeded","failed","cancelled","timed_out"].includes(actual?.status)) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    expect(actual?.startedAt).toBeTruthy();
    expect(actual.agentId).toBe(f.owner);
    expect(actual.wakeupRequestId).toBe(receipt.wake.id);
    expect(actual.contextSnapshot.issueId).toBe(f.issueId);
    expect(actual.contextSnapshot.paperclipWake.commentIds).toContain(receipt.comment.id);
    expect(actual.contextSnapshot.paperclipWake.issue.id).toBe(f.issueId);
  }, 30_000);
  it("does not accept JSON-like forged durable wake authority", async () => {
    const f=await fixture(), commentId=randomUUID(), callback=vi.fn(async()=>{});
    await expect(heartbeatService(db).wakeup(f.owner,{source:"automation",triggerDetail:"system",reason:"issue_commented",
      requestedByActorType:"system",requestedByActorId:f.pluginId,payload:{issueId:f.issueId,commentId},
      contextSnapshot:{issueId:f.issueId,sourceCommentId:commentId},durableEvidenceRequest:{id:randomUUID(),companyId:f.companyId,
        agentId:f.owner,issueId:f.issueId,commentId,requestedByActorType:"system",requestedByActorId:f.pluginId,
        requestedAt:new Date(),idempotencyKey:"forged",authorize:callback}})).rejects.toThrow("evidence_wakeup_binding_denied");
    expect(callback).not.toHaveBeenCalled();
    expect(await db.select().from(issueComments)).toHaveLength(0);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
  });
  it("permits the owned direct path without manufacturing a board run", async () => {
    const f = await fixture();
    const receipt = await f.svc.issues.evidenceDelivery({...f.params, actorRunId: undefined});
    expect(receipt.comment.authorAgentId).toBe(f.author);
    expect(receipt.comment.createdByRunId).toBeNull();
    expect(receipt.wake.payload.commentId).toBe(receipt.comment.id);
  });
});
