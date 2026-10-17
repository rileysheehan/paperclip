// Narrow Mercury evidence transport. The DB primary keys, not a client marker,
// make lost replies safe across processes/runs. No new table or migration.
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, issues, heartbeatRuns, issueComments, agentWakeupRequests, activityLog } from "@paperclipai/db";
import { createDurableEvidenceWakeupRequest } from "./durable-evidence-wakeup.js";
import { observeCrossIssueInfluence, crossIssueInfluenceLimitError } from "./cross-issue-influence-limit.js";
import type { heartbeatService } from "./heartbeat.js";

export interface EvidenceDeliveryInput {
  companyId: string; issueId: string; authorAgentId: string; actorRunId?: string;
  deliveryId: string; evidenceDigest: string; expectedOwnerId: string; body: string;
  mode: "read" | "deliver"; remainingWrites?: number;
}
function stableId(parts: string[]) {
  const x = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${x.slice(0,8)}-${x.slice(8,12)}-5${x.slice(13,16)}-a${x.slice(17,20)}-${x.slice(20,32)}`;
}
const fail = (s: string): never => { throw new Error(s); };
const statuses = ["todo", "in_progress", "in_review", "blocked"];
export function pluginEvidenceDelivery(db: Db, pluginId: string, heartbeat: Pick<ReturnType<typeof heartbeatService>, "wakeup">) {
  return async (p: EvidenceDeliveryInput) => {
    if (!p || !["read", "deliver"].includes(p.mode) || !/^[a-f0-9]{64}$/.test(p.deliveryId)
      || !/^[a-f0-9]{64}$/.test(p.evidenceDigest) || typeof p.body !== "string" || !p.body.trim()
      || Buffer.byteLength(p.body) > 16000) fail("evidence_invalid");
    let allowance = p.remainingWrites ?? 0;
    if (!Number.isSafeInteger(allowance) || allowance < 0 || allowance > 20) fail("evidence_allowance_invalid");
    const commentId = stableId(["mercury-evidence-comment-v1", p.companyId, p.issueId, p.expectedOwnerId, p.deliveryId]);
    const wakeId = stableId(["mercury-evidence-wake-v1", pluginId, commentId]);
    const requestKey = `mercury-evidence:v1:${p.deliveryId}:${p.evidenceDigest}:${p.expectedOwnerId}`;
    // Called while the normal native issue lock is held, including at admission.
    async function authorize(tx: Db) {
      const [issue] = await tx.select().from(issues).where(and(eq(issues.id, p.issueId), eq(issues.companyId, p.companyId))).for("update");
      const [actor] = await tx.select().from(agents).where(and(eq(agents.id, p.authorAgentId), eq(agents.companyId, p.companyId)));
      if (!issue || !actor || ["terminated", "pending_approval", "paused"].includes(actor.status)) fail("evidence_actor_or_company_denied");
      if (![issue.assigneeAgentId, issue.createdByAgentId].includes(actor.id) && actor.role !== "ceo") fail("evidence_target_not_owned");
      if (issue.assigneeUserId || issue.assigneeAgentId !== p.expectedOwnerId || !statuses.includes(issue.status)) fail("evidence_target_changed");
      if (p.actorRunId) {
        const [run] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, p.actorRunId),
          eq(heartbeatRuns.companyId, p.companyId), eq(heartbeatRuns.agentId, p.authorAgentId))).for("update");
        if (!run || run.status !== "running" || !(run.contextSnapshot?.issueId || run.contextSnapshot?.taskId)) fail("evidence_current_run_denied");
      } else if (actor.role === "ceo") fail("evidence_relay_run_required");
      return issue;
    }
    async function spend(tx: Db) {
      if (allowance < 1) fail("evidence_allowance_exhausted");
      if (p.actorRunId) {
        const decision = await observeCrossIssueInfluence(tx, {companyId: p.companyId, runId: p.actorRunId,
          agentId: p.authorAgentId, targetIssueId: p.issueId, kind: "comment"});
        if (decision && !decision.allowed) fail(crossIssueInfluenceLimitError(decision).error);
      }
      allowance -= 1;
    }
    function verify(comment: typeof issueComments.$inferSelect) {
      if (comment.id !== commentId || comment.companyId !== p.companyId || comment.issueId !== p.issueId
        || comment.clientRequestId !== requestKey || comment.body !== p.body || comment.authorType !== "agent"
        || !comment.authorAgentId || comment.authorUserId || comment.deletedAt) fail("evidence_receipt_conflict");
    }
    let reservedHere = false;
    const comment = await db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Db;
      await authorize(tx);
      const [existing] = await tx.select().from(issueComments).where(eq(issueComments.id, commentId));
      if (existing) { verify(existing); return existing; }
      if (p.mode === "read") return null;
      // Leave room for the wake too, before creating a new comment.
      if (allowance < 2) fail("evidence_allowance_exhausted");
      await spend(tx);
      await spend(tx); // Atomically reserve the same run's wake attempt before committing the comment.
      reservedHere = true;
      const [inserted] = await tx.insert(issueComments).values({id: commentId, companyId: p.companyId, issueId: p.issueId,
        authorAgentId: p.authorAgentId, authorType: "agent", createdByRunId: p.actorRunId ?? null,
        clientRequestId: requestKey, body: p.body}).returning();
      await tx.insert(activityLog).values({companyId: p.companyId, actorType: "agent", actorId: p.authorAgentId,
        agentId: p.authorAgentId, runId: p.actorRunId ?? null, entityType: "issue", entityId: p.issueId,
        action: "issue.comment.created", details: {commentId, deliveryId: p.deliveryId, evidenceDigest: p.evidenceDigest,
          wakeId, wakeReservedRunId:p.actorRunId ?? null}});
      return inserted;
    });
    if (!comment) return {schema: "mercury.evidence-receipt.v1", authoritative: true, comment: null, wake: null};
    verify(comment);
    const readWake = async () => {
      const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
      if (wake && (wake.companyId !== p.companyId || wake.agentId !== p.expectedOwnerId
        || wake.requestedByActorType !== "system" || wake.requestedByActorId !== pluginId
        || wake.payload?.issueId !== p.issueId || wake.payload?.commentId !== commentId
        || wake.payload?.evidenceDeliveryId !== p.deliveryId)) fail("evidence_wake_conflict");
      return wake ?? null;
    };
    if (p.mode === "deliver" && !await readWake()) {
      const request = createDurableEvidenceWakeupRequest({id: wakeId, companyId: p.companyId, agentId: p.expectedOwnerId,
        issueId: p.issueId, commentId, requestedAt: comment.createdAt, requestedByActorType: "system", requestedByActorId: pluginId,
        authorize: async (tx) => {
          await authorize(tx);
          const [reserved] = p.actorRunId ? await tx.select({id:activityLog.id}).from(activityLog).where(and(
            eq(activityLog.companyId,p.companyId), eq(activityLog.runId,p.actorRunId), eq(activityLog.actorId,p.authorAgentId),
            eq(activityLog.action,"issue.comment.created"), eq(activityLog.entityId,p.issueId),
            sql`${activityLog.details}->>'commentId' = ${commentId}`,
            sql`${activityLog.details}->>'wakeId' = ${wakeId}`,
            sql`${activityLog.details}->>'wakeReservedRunId' = ${p.actorRunId}`,
          )).limit(1) : [];
          // A different sweep/run pays for its own recovery. The initial run's
          // reservation survives a lost reply and concurrent calls without recharge.
          if (!(p.actorRunId ? reserved : reservedHere)) await spend(tx);
        }});
      await heartbeat.wakeup(p.expectedOwnerId, {source: "automation", triggerDetail: "system", reason: "issue_commented",
        requestedByActorType: "system", requestedByActorId: pluginId, durableEvidenceRequest: request,
        issueStateGuard: {assigneeAgentId: p.expectedOwnerId, statuses}, allowRunCoalescing: false,
        payload: {issueId: p.issueId, commentId, evidenceDeliveryId: p.deliveryId, mutation: "comment"},
        contextSnapshot: {issueId: p.issueId, taskId: p.issueId, sourceCommentId: commentId, wakeReason: "issue_commented",
          evidenceDeliveryId: p.deliveryId, source: "plugin:mercury.agent-bridge:evidence"}});
    }
    const wake = await readWake();
    const [run] = wake?.runId ? await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake.runId)) : [];
    // Never return the full run/wake snapshots: those can contain unrelated
    // private history and exceed the bounded evidence reader. Retain exact joins.
    const context = run?.contextSnapshot ?? {};
    const packet = context.paperclipWake as {issue?: {id?: string}; commentIds?: string[]} | undefined;
    return {schema: "mercury.evidence-receipt.v1", authoritative: true, comment,
      wake: wake ? {id:wake.id, companyId:wake.companyId, agentId:wake.agentId, runId:wake.runId, status:wake.status,
        requestedByActorType:wake.requestedByActorType, requestedByActorId:wake.requestedByActorId,
        idempotencyKey:wake.idempotencyKey, payload:{issueId:wake.payload?.issueId,commentId:wake.payload?.commentId,
          evidenceDeliveryId:wake.payload?.evidenceDeliveryId}} : null,
      run: run ? {id:run.id,companyId:run.companyId,agentId:run.agentId,wakeupRequestId:run.wakeupRequestId,
        status:run.status,startedAt:run.startedAt,contextSnapshot:{issueId:context.issueId,
          wakeCommentId:context.wakeCommentId,wakeCommentIds:context.wakeCommentIds,
          paperclipWake:packet ? {issue:{id:packet.issue?.id},commentIds:packet.commentIds} : undefined}} : null};
  };
}
