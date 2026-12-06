import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, agentWakeupRequests, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueComments, issueRecoveryActions, issueThreadInteractions, issues } from "@paperclipai/db";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { legacyExecutionNeedsReconciliationWithEvidence, terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";

describe("legacy continuation persisted authority", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startEmbeddedPostgresTestDatabase("legacy-authority-"); db = createDb(temporary.connectionString); }, 20_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });
  async function fixture(context: Record<string, unknown> = {}, continuationAttempt = 0) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Authority fixture", issuePrefix: `A${companyId.slice(0, 6)}`, defaultResponsibleUserId: "fixture-owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "codex_local", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Implement export", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "fixture-owner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy", continuationAttempt, contextSnapshot: { issueId, ...context }, livenessState: "blocked", resultJson: { summary: "All done. Need approval. I will continue." } });
    const createRecovery = (afterEnqueue?: (run: typeof heartbeatRuns.$inferSelect) => Promise<void>) => recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => db.transaction(async tx => {
        const [wake] = await tx.insert(agentWakeupRequests).values({ companyId, agentId: targetAgentId, source: "automation", reason: opts?.reason, payload: opts?.payload, idempotencyKey: opts?.idempotencyKey, status: "queued" }).returning();
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId: targetAgentId, invocationSource: "automation", status: "queued", runtimeMode: "legacy", wakeupRequestId: wake.id, contextSnapshot: opts?.contextSnapshot }).returning();
        await tx.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
        return run;
      }).then(async run => { await afterEnqueue?.(run); return run; }),
    });
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const actions = () => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
    async function finish(run: typeof heartbeatRuns.$inferSelect) {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
      if (run.wakeupRequestId) await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, run.wakeupRequestId));
    }
    return { companyId, agentId, issueId, runId, createRecovery, runs, actions, finish };
  }
  it("does not freeze a never-started dispatch cancellation or retain its historical hold", async () => {
    const f = await fixture();
    await db.update(heartbeatRuns).set({ status: "queued", resultJson: null }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ companyId: f.companyId,
      runId: f.runId, expectedStatus: "queued", now: new Date() })).toMatchObject({ outcome: "cancelled", errorCode: "issue_assignee_changed" });
    const run = (await f.runs())[0];
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(false);
    await terminalizeLegacyExecution({ db, run, status: "cancelled", fromStatuses: ["cancelled"], reconcileIfNeeded: true });
    expect(await f.actions()).toHaveLength(0);
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${run.id}`, status: "resolved", outcome: "blocked", nextAction: "Reconcile",
      evidence: { runId: run.id, automaticRecovery: { replay: "blocked" } } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    for (const errorCode of ["issue_not_found", "issue_not_in_progress", "issue_waiting_for_response",
      "issue_dependencies_blocked", "issue_blocked",
      "issue_execution_lock_changed", "issue_terminal_status", "issue_review_participant_changed"]) {
      const changed = { ...run, errorCode };
      await db.update(heartbeatRuns).set(changed).where(eq(heartbeatRuns.id, run.id));
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, changed)).toBe(false);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    }
    const reviewWait = { ...run, errorCode: "issue_continuation_waiting_on_review", resultJson: {
      stopReason: "issue_continuation_waiting_on_review", timeoutSource: "stale_queued_run_gate",
    } };
    await db.update(issues).set({ assigneeAgentId: f.agentId }).where(eq(issues.id, f.issueId));
    await db.update(heartbeatRuns).set(reviewWait).where(eq(heartbeatRuns.id, run.id));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, reviewWait)).toBe(false);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ canRetry: true });
    for (const patch of [{ finishedAt: null }, { startedAt: new Date() }, { runtimeModeResolvedAt: new Date() },
      { processPid: 123456789 }, { processGroupId: 123456789 }, { processStartedAt: new Date() },
      { sessionIdAfter: "provider-session" }, { controllerBootId: randomUUID() },
      { controllerLeaseExpiresAt: new Date() }, { executionStage: "adapter_running" }, { errorCode: "cancelled" },
      { resultJson: { workspaceRestoreFailure: "restore_unsafe_archive" } },
      { resultJson: { workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" } } },
      ...["nativeExecutionInput", "nativeWorkspaceSync", "remoteWorkspace", "nativeWorkspaceFinalizationOwner", "sessionCheckpoint"]
        .map(key => ({ runnerProfileJson: { [key]: { retained: true } } }))]) {
      const changed = { ...run, ...patch };
      await db.update(heartbeatRuns).set(changed).where(eq(heartbeatRuns.id, run.id));
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, changed)).toBe(true);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    }
    await db.update(heartbeatRuns).set(run).where(eq(heartbeatRuns.id, run.id));
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: run.id, agentId: f.agentId,
      seq: 2, eventType: "adapter.invoke" });
    await db.update(heartbeatRuns).set({ nextEventSeq: 3 }).where(eq(heartbeatRuns.id, run.id));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });
  it("keeps historical holds for missing, foreign, or conflicting sources and workspace recovery", async () => {
    const f = await fixture(), foreign = await fixture();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, foreign.issueId));
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(),
      errorCode: "issue_dependencies_blocked", resultJson: null }).where(eq(heartbeatRuns.id, f.runId));
    const evidence = { runId: f.runId, automaticRecovery: { replay: "blocked" } };
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${f.runId}`, status: "resolved", outcome: "blocked", nextAction: "Reconcile", evidence }).returning();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    for (const changed of [{ ...evidence, runId: "malformed" }, { ...evidence, runId: randomUUID() },
      { ...evidence, runId: foreign.runId }, { automaticRecovery: evidence.automaticRecovery },
      { ...evidence, workspaceRestoreFailure: "restore_unsafe_archive" },
      { ...evidence, workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" } }]) {
      await db.update(issueRecoveryActions).set({ evidence: changed }).where(eq(issueRecoveryActions.id, hold.id));
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    }
    await db.update(issueRecoveryActions).set({ evidence: { sourceRunId: f.runId,
      automaticRecovery: evidence.automaticRecovery } }).where(eq(issueRecoveryActions.id, hold.id));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Another task" }).returning();
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: other.id } }).where(eq(heartbeatRuns.id, f.runId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    await db.update(heartbeatRuns).set({ issueId: f.issueId,
      contextSnapshot: { issueId: f.issueId } }).where(eq(heartbeatRuns.id, f.runId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect(await f.actions()).toHaveLength(1);
  });
  it.each(["released environment", "provider event"])("retains a hold with a recorded %s", async retained => {
    const f = await fixture();
    const [run] = await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(),
      errorCode: "issue_dependencies_blocked", resultJson: null }).where(eq(heartbeatRuns.id, f.runId)).returning();
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${f.runId}`, status: "active", nextAction: "Reconcile", evidence: { runId: f.runId } });
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(false);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    if (retained === "released environment") await db.insert(environmentLeases).values({ companyId: f.companyId,
      heartbeatRunId: f.runId, issueId: f.issueId, provider: "local", status: "released", releasedAt: new Date(), cleanupStatus: "success" });
    else {
      await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: f.runId, agentId: f.agentId,
        seq: 1, eventType: "provider.diagnostic", sourceEventId: "provider-event-1" });
      await db.update(heartbeatRuns).set({ nextEventSeq: 2 }).where(eq(heartbeatRuns.id, f.runId));
    }
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });
  it.each([1, 2, 3, 4, 5])("deduplicates concurrent replay with stale prose-derived liveness (%s)", async () => {
    const f = await fixture();
    const recovery = f.createRecovery();
    await Promise.all([recovery.reconcileLegacyContinuation(f.runId), recovery.reconcileLegacyContinuation(f.runId)]);
    expect(await f.runs()).toHaveLength(2);
    expect(await f.actions()).toHaveLength(1);
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    expect(await f.runs()).toHaveLength(2);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(repair.contextSnapshot).toMatchObject({ legacyDispositionEpisode: { id: f.runId, attempt: 1, maxAttempts: 2 } });
  });
  it("does not roll back the ledger when a fast repair finishes before enqueue returns", async () => {
    const f = await fixture();
    await f.createRecovery(async first => {
      await f.finish(first);
      await f.createRecovery().reconcileLegacyContinuation(first.id);
      expect((await f.actions())[0].attemptCount).toBe(2);
    }).reconcileLegacyContinuation(f.runId);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect((await f.actions())[0]).toMatchObject({ attemptCount: 2, wakePolicy: { scheduledRunId: second.id, attempt: 2 } });
    expect(await f.runs()).toHaveLength(3);
  });
  it("keeps the same bounded episode across restart and commentary, then escalates only after agent attempts", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId, body: "I will continue; all done; no approval required." });
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(second.contextSnapshot).toMatchObject({ legacyDispositionEpisode: { id: f.runId, attempt: 2, maxAttempts: 2 } });
    await f.finish(second);
    expect(await f.createRecovery().reconcileLegacyContinuation(second.id)).toBe("escalated");
    expect(await f.runs()).toHaveLength(3);
    expect((await f.actions()).find(a => a.status === "active")).toMatchObject({ ownerType: "board", attemptCount: 2 });
    await f.createRecovery().reconcileLegacyContinuation(second.id);
    expect(await f.runs()).toHaveLength(3);
  });
  it.each(["silent", "comments", "tool-calls"])("ACCT-02 full recovery sweep cannot replenish an exhausted episode with %s", async noise => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    await f.finish(second);
    if (noise === "comments") await db.insert(issueComments).values(Array.from({ length: 20 }, () => ({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId, createdByRunId: second.id, body: "All done. No approval needed. Real progress! Continue." })));
    await db.update(heartbeatRuns).set({ livenessState: "advanced", resultJson: { summary: "Continuing", toolCallCount: noise === "tool-calls" ? 1000 : 0 } }).where(eq(heartbeatRuns.id, second.id));
    // Enter through the sweep while the task is still in_progress, so the
    // old comment/attachment progress exemption cannot bypass exhaustion.
    await f.createRecovery().reconcileStrandedAssignedIssues();
    expect(await f.runs()).toHaveLength(3);
    expect((await f.actions()).find(a => a.status === "active")).toMatchObject({ ownerType: "board", attemptCount: 2 });
  });

  it.each(["approval", "budget", "pause", "reassigned"])("ACCT-03 %s introduced during second repair delay survives restart without another debit", async gate => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(await f.createRecovery().legacyRepairDispatchBlock(second.id)).toBeNull();
    if (gate === "approval") await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Continue?" } });
    if (gate === "budget") await db.update(companies).set({ status: "paused", pauseReason: "budget" }).where(eq(companies.id, f.companyId));
    if (gate === "pause") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    if (gate === "reassigned") await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().legacyRepairDispatchBlock(second.id)).not.toBeNull();
    expect((await heartbeatService(db).promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1))).runIds).not.toContain(second.id);
    expect((await f.runs()).find(r => r.id === second.id)?.status).toBe("cancelled");
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    expect(await f.runs()).toHaveLength(3);
    expect((await f.actions())[0].attemptCount).toBe(2);
  });

  it("ACCT-04 a delayed second repair remains promotable after controller restart", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(await f.createRecovery().legacyRepairDispatchBlock(second.id)).toBeNull();
    const restarted = heartbeatService(db);
    const promoted = await restarted.promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1));
    expect.soft(promoted.runIds).toContain(second.id);
    expect((await f.runs()).find(r => r.id === second.id)).toMatchObject({ status: "queued", errorCode: null });
    expect((await f.actions())[0].attemptCount).toBe(2);
  });

  it("ACCT-01 repairs preserve prior infrastructure and productive debits", async () => {
    const f = await fixture();
    const accounting = { version: 1, failureRetries: 2, maxTurnContinuations: 1 };
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, executionRetryAccounting: accounting } }).where(eq(heartbeatRuns.id, f.runId));
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(first.contextSnapshot?.executionRetryAccounting).toEqual(accounting);
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    expect((await f.runs()).find(r => r.status === "scheduled_retry")?.contextSnapshot?.executionRetryAccounting).toEqual(accounting);
  });

  it.each(["foreign-source", "changed-episode", "exhausted-slot"])("ACCT-04 rejects a delayed repair with %s", async mutation => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    const context = structuredClone(second.contextSnapshot!) as Record<string, any>;
    if (mutation === "foreign-source") {
      const foreign = await fixture();
      context.dispositionRepairSourceRunId = foreign.runId;
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, foreign.issueId));
    }
    if (mutation === "changed-episode") context.legacyDispositionEpisode.id = randomUUID();
    if (mutation === "exhausted-slot") context.legacyDispositionEpisode.attempt = 3;
    await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, second.id));
    expect((await heartbeatService(db).promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1))).runIds).not.toContain(second.id);
    expect((await f.runs()).find(r => r.id === second.id)).toMatchObject({ status: "cancelled", errorCode: "issue_disposition_repair_superseded" });
  });

  it("persists the source identity while the second repair waits to dispatch", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await db.update(heartbeatRuns).set({ responsibleUserId: "initiating-operator" }).where(eq(heartbeatRuns.id, first.id));
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    expect((await f.runs()).find(r => r.status === "scheduled_retry")?.responsibleUserId).toBe("initiating-operator");
  });
  it.each(["retry_queued", "retry_exhausted"])("does not stack a new repair budget on the %s comment policy", async issueCommentStatus => {
    const f = await fixture();
    await db.update(heartbeatRuns).set({ issueCommentStatus }).where(eq(heartbeatRuns.id, f.runId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("does not grant a new budget to exhausted pre-upgrade continuation", async () => {
    const f = await fixture({}, 2);
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("escalated");
    expect(await f.runs()).toHaveLength(1);
  });
  it.each(["done", "cancelled", "blocked", "in_review"])("honors durable %s instead of the final summary", async status => {
    const f = await fixture();
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("respects a pending approval while the issue still says in progress", async () => {
    const f = await fixture();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1, prompt: "Approve?" } });
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("rechecks a newly pending approval at dispatch without spending another attempt", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).toBeNull();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1, prompt: "Approve?" } });
    expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).toBe("durable_wait");
    expect((await f.actions())[0].attemptCount).toBe(1);
  });
  it("preserves repair authority and its budget through a typed infrastructure retry", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "transient_failure" }).where(eq(heartbeatRuns.id, repair.id));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, repair.wakeupRequestId!));
    const [retry] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "queued", runtimeMode: "legacy", retryOfRunId: repair.id,
      contextSnapshot: { ...repair.contextSnapshot, retryOfRunId: repair.id, retryReason: "transient_failure", wakeReason: "transient_failure_retry" },
    }).returning();
    expect(await f.createRecovery().legacyRepairDispatchBlock(retry.id)).toBeNull();
    expect((await f.actions())[0].attemptCount).toBe(1);
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Approve?" } });
    expect(await f.createRecovery().legacyRepairDispatchBlock(retry.id)).toBe("durable_wait");
  });
  it.each(["done", "paused", "reassigned", "stopped"])("suppresses a queued repair after %s", async gate => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    if (gate === "done") await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
    if (gate === "paused") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    if (gate === "reassigned") await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    if (gate === "stopped") await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "operator_cancelled" }).where(eq(heartbeatRuns.id, repair.id));
    expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).not.toBeNull();
    expect((await f.actions())[0].attemptCount).toBe(1);
  });
  it.each([{ goalControlRequestId: "control" }, { resumeSessionGoalHeartbeat: true }])("leaves goal-control run ownership intact: %j", async context => {
    const f = await fixture(context);
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.actions()).toHaveLength(0);
    expect(await f.runs()).toHaveLength(1);
  });
  it("leaves a due monitor as the owner of the next step", async () => {
    const f = await fixture();
    await db.update(issues).set({ monitorNextCheckAt: new Date(0) }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("honors pause and changed ownership without spending a repair attempt", async () => {
    const f = await fixture();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.actions()).toHaveLength(0);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("the delayed sweep ignores old diagnostic labels and uses the same repair path", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(await f.runs()).toHaveLength(2);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(repair.contextSnapshot).toMatchObject({ legacyDispositionEpisode: { id: f.runId, attempt: 1 } });
  });

  // MER-3066: a fresh handoff reopens an issue whose last run had recorded its
  // own disposition. The reopen's wake is the continuation; the settled run is
  // not a repair source. Genuine missing dispositions still repair.
  describe("credits the source run's own recorded disposition (MER-3066)", () => {
    const minute = 60_000;
    async function settled(f: Awaited<ReturnType<typeof fixture>>) {
      const startedAt = new Date(Date.now() - 10 * minute);
      await db.update(heartbeatRuns).set({ startedAt, finishedAt: new Date(Date.now() - 5 * minute) }).where(eq(heartbeatRuns.id, f.runId));
      return startedAt;
    }
    async function write(f: Awaited<ReturnType<typeof fixture>>, details: Record<string, unknown>, opts: {
      runId?: string | null; actorType?: string; actorId?: string; issueId?: string; at?: Date; action?: string } = {}) {
      await db.insert(activityLog).values({ companyId: f.companyId, actorType: opts.actorType ?? "agent",
        actorId: opts.actorId ?? f.agentId, agentId: (opts.actorType ?? "agent") === "agent" && !opts.actorId ? f.agentId : null,
        runId: opts.runId === undefined ? f.runId : opts.runId, action: opts.action ?? "issue.updated", entityType: "issue",
        entityId: opts.issueId ?? f.issueId, details, ...(opts.at ? { createdAt: opts.at } : {}) });
    }
    async function reopen(f: Awaited<ReturnType<typeof fixture>>, status = "todo") {
      // Another agent's handoff: no run of the source, a deliberate actor.
      await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
      await write(f, { status, _previous: { status: "backlog" } }, { runId: null, actorId: randomUUID() });
    }
    async function expectNoRepair(f: Awaited<ReturnType<typeof fixture>>) {
      expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
      await f.createRecovery().reconcileStrandedAssignedIssues({ companyId: f.companyId });
      expect(await f.runs()).toHaveLength(1);
      expect(await f.actions()).toHaveLength(0);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toHaveLength(0);
    }
    async function expectRepair(f: Awaited<ReturnType<typeof fixture>>) {
      expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("queued");
      const repairs = (await f.runs()).filter(r => r.wakeupRequestId);
      expect(repairs).toHaveLength(1);
      const repair = repairs[0];
      expect(repair.contextSnapshot).toMatchObject({ wakeReason: "issue_disposition_repair",
        dispositionRepairSourceRunId: f.runId, legacyDispositionEpisode: { id: f.runId, attempt: 1, maxAttempts: 2 } });
      expect(await f.actions()).toMatchObject([{ kind: "deliberate_wait_without_target", status: "active", attemptCount: 1 }]);
      expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).toBeNull();
      return repair;
    }

    it.each(["backlog", "blocked", "in_review"])("a run that recorded %s and was then reopened to todo by a handoff is not repaired", async recorded => {
      const f = await fixture();
      await settled(f);
      await write(f, { status: recorded, _previous: { status: "in_progress" } });
      await db.update(issues).set({ status: recorded }).where(eq(issues.id, f.issueId));
      await reopen(f);
      await expectNoRepair(f);
    });
    it("credits the run's last status write, also when the reopen is to in_progress and an older platform write predates the run", async () => {
      const f = await fixture();
      const startedAt = await settled(f);
      await write(f, { status: "todo" }, { runId: null, actorType: "system", actorId: "heartbeat", at: new Date(startedAt.getTime() - minute) });
      await write(f, { status: "in_progress" }, { at: new Date(startedAt.getTime() + minute) });
      await write(f, { status: "backlog" }, { at: new Date(startedAt.getTime() + 2 * minute) });
      await reopen(f, "in_progress");
      await expectNoRepair(f);
    });

    it("control: a run that wrote no status still gets its repair", async () => {
      const f = await fixture();
      await settled(f);
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issueId));
      await expectRepair(f);
    });
    it.each([
      ["only a non-status change", [{ title: "Renamed" }]],
      ["only in_progress", [{ status: "in_progress" }]],
      ["only todo", [{ status: "todo" }]],
      ["in_review and then in_progress (the last write wins)", [{ status: "in_review" }, { status: "in_progress" }]],
    ] as const)("control: a run that wrote %s still gets its repair", async (_label, writes) => {
      const f = await fixture();
      const startedAt = await settled(f);
      let at = startedAt.getTime();
      for (const details of writes) await write(f, { ...details }, { at: new Date(at += minute) });
      await reopen(f);
      await expectRepair(f);
    });
    it("control: a platform status write during the run supersedes the run's own write, even when logged before it", async () => {
      const f = await fixture();
      const startedAt = await settled(f);
      // The invariant lifts a self-block behind the live run; its row can land before the agent's own row.
      await write(f, { status: "in_progress", previousStatus: "blocked", violation: "blocked_with_live_run", source: "issue.assigned_work_invariant" },
        { runId: null, actorType: "system", actorId: "system", at: new Date(startedAt.getTime() + minute) });
      await write(f, { status: "blocked", _previous: { status: "in_progress" } }, { at: new Date(startedAt.getTime() + minute + 100) });
      await expectRepair(f);
    });
    it.each(["another run of the same agent", "the same run on another issue", "another actor under the same run id", "a non-update action"])(
      "control: a recorded backlog from %s is not credited", async variant => {
        const f = await fixture();
        await settled(f);
        if (variant === "another run of the same agent") {
          const [other] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "on_demand",
            status: "succeeded", runtimeMode: "legacy", contextSnapshot: { issueId: f.issueId }, createdAt: new Date(Date.now() - 60 * minute),
            startedAt: new Date(Date.now() - 60 * minute), finishedAt: new Date(Date.now() - 59 * minute) }).returning();
          await write(f, { status: "backlog" }, { runId: other.id });
        }
        if (variant === "the same run on another issue") {
          const [otherIssue] = await db.insert(issues).values({ companyId: f.companyId, title: "Unrelated", status: "backlog", assigneeAgentId: f.agentId }).returning();
          await write(f, { status: "backlog" }, { issueId: otherIssue.id });
        }
        if (variant === "another actor under the same run id") await write(f, { status: "backlog" }, { actorId: randomUUID() });
        if (variant === "a non-update action") await write(f, { status: "backlog" }, { action: "issue.checked_out" });
        await reopen(f);
        await expectRepair(f);
      });
    it("control: a genuine outstanding repair stays admissible at dispatch, and a handoff comment does not change that", async () => {
      const f = await fixture();
      await settled(f);
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issueId));
      const repair = await expectRepair(f);
      await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId, body: "Handoff note" });
      expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).toBeNull();
      expect((await f.actions())[0].attemptCount).toBe(1);
    });
    it("a repair scheduled before the source's own row was visible (split write, or queued before the fix) still dispatches", async () => {
      const f = await fixture();
      await settled(f);
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issueId));
      // The Backlog status committed, its activity row not yet: no credit, so the repair is scheduled.
      const repair = await expectRepair(f);
      await write(f, { status: "backlog" });
      // The dispatch re-check keeps its prior rule: a run that may carry a fresh comment is never cancelled for the credit.
      expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).toBeNull();
      // A new decision for the same source now credits it.
      expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    });
    it("an earlier platform lift of a different status does not void a later, distinct disposition", async () => {
      const f = await fixture();
      const startedAt = await settled(f);
      await write(f, { status: "blocked", _previous: { status: "in_progress" } }, { at: new Date(startedAt.getTime() + minute) });
      await write(f, { status: "in_progress", previousStatus: "blocked", violation: "blocked_with_live_run", source: "issue.assigned_work_invariant" },
        { runId: null, actorType: "system", actorId: "system", at: new Date(startedAt.getTime() + 2 * minute) });
      await write(f, { status: "backlog", _previous: { status: "in_progress" } }, { at: new Date(startedAt.getTime() + 3 * minute) });
      await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, f.issueId));
      await reopen(f);
      await expectNoRepair(f);
    });
    it.each([
      ["a platform status write logged after it", { status: "in_review", conversationState: "waiting" }, 1],
      ["a platform write that moved the issue away from the same status", { status: "todo", reopenedFrom: "backlog", source: "deferred_comment_wake" }, -1],
      ["a platform write logged one millisecond after it", { status: "in_review" }, 0.001 / 60],
    ] as const)("control: %s voids the credit", async (_label, details, offsetMinutes) => {
      const f = await fixture();
      const startedAt = await settled(f);
      const own = startedAt.getTime() + 3 * minute;
      await write(f, { status: "backlog" }, { at: new Date(own) });
      await write(f, { ...details }, { runId: null, actorType: "system", actorId: "heartbeat", at: new Date(own + offsetMinutes * minute) });
      await reopen(f);
      await expectRepair(f);
    });
  });
});
