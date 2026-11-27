// MER-612: a human comment relayed by a plugin (Mercury's agent bridge: Riley's
// Telegram reply) must start the assignee's parked scheduled retry now, as his
// board comment would, instead of leaving it to its provider backoff.
//
// Live shape (MER-605, 2026-10-10): issue in_progress, its executionRunId is the
// assignee's `scheduled_retry` run (reason transient_failure, ~2 h out), and the
// bridge's `issue_commented` wake was stored `coalesced` into that run, which
// then kept its schedule. r2 adds Vasco's MER-613 adverse controls: competing
// commits between the wake and the decision, a parked retry carrying an
// interaction continuation (the reply is deferred, not coalesced), and the
// outcome checker's exact SQL on these fixtures.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

// Hooks on the real heartbeat service: count/fail the due-retry promotion, and
// commit competing writes right after the comment's wake (before the decision).
const hooks = vi.hoisted(() => ({
  promoteMode: "none" as "none" | "throw",
  promoteCalls: 0,
  afterWake: null as null | (() => Promise<void>),
}));
vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return {
    ...actual,
    heartbeatService: (...args: Parameters<typeof actual.heartbeatService>) => {
      const svc = actual.heartbeatService(...args);
      return {
        ...svc,
        wakeup: async (...wakeArgs: Parameters<typeof svc.wakeup>) => {
          const result = await svc.wakeup(...wakeArgs);
          if (hooks.afterWake) {
            const hook = hooks.afterWake;
            hooks.afterWake = null;
            await hook();
          }
          return result;
        },
        promoteDueScheduledRetries: async (...promoteArgs: Parameters<typeof svc.promoteDueScheduledRetries>) => {
          hooks.promoteCalls += 1;
          if (hooks.promoteMode === "throw") throw new Error("injected promotion failure");
          return svc.promoteDueScheduledRetries(...promoteArgs);
        },
      };
    },
  };
});

const { buildHostServices } = await import("../services/plugin-host-services.js");
const { heartbeatService } = await import("../services/heartbeat.js");
const checker = createRequire(import.meta.url)("../../../.mer612-artifacts/mer612-bridge-retry-wakes.cjs");

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function createEventBusStub() {
  return {
    forPlugin() {
      return { emit: async () => {}, subscribe: () => {} };
    },
  } as any;
}

function issuePrefix(id: string) {
  return `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping MER-612 plugin comment scheduled-retry tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("plugin human comment starts a parked scheduled retry (MER-612)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-mer612-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    hooks.promoteMode = "none";
    hooks.promoteCalls = 0;
    hooks.afterWake = null;
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await db.delete(heartbeatRunEvents);
      await db.delete(activityLog);
      try {
        await db.delete(issueRecoveryActions);
        await db.update(issues).set({ executionRunId: null, checkoutRunId: null });
        await db.update(heartbeatRuns).set({ wakeupRequestId: null });
        await db.update(agentWakeupRequests).set({ runId: null });
        await db.delete(agentWakeupRequests);
        await db.delete(heartbeatRuns);
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAgent(companyId: string, name: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: { command: "true" },
      // One slot, held below by an unrelated running run, so a promoted or
      // admitted run stays `queued` and countable instead of dispatching a
      // real process.
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      permissions: {},
    });
    const [busy] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: {},
    }).returning();
    return { agentId, busyRunId: busy!.id };
  }

  async function seedRetryRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    status: "scheduled_retry" | "queued" | "running";
    dueInMs: number;
    extraContext?: Record<string, unknown>;
  }) {
    const failedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: failedRunId,
      companyId: input.companyId,
      agentId: input.agentId,
      status: "failed",
      errorCode: "provider_quota",
      invocationSource: "assignment",
      contextSnapshot: { issueId: input.issueId, taskId: input.issueId, taskKey: input.issueId, wakeReason: "issue_assigned" },
    });
    const retryWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: retryWakeId,
      companyId: input.companyId,
      agentId: input.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "transient_failure_retry",
      payload: { issueId: input.issueId, retryOfRunId: failedRunId, retryReason: "transient_failure", scheduledRetryAttempt: 1 },
      status: "queued",
      requestedByActorType: "system",
    });
    const retryRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: retryRunId,
      companyId: input.companyId,
      agentId: input.agentId,
      status: input.status,
      invocationSource: "automation",
      triggerDetail: "system",
      wakeupRequestId: retryWakeId,
      retryOfRunId: failedRunId,
      scheduledRetryAt: new Date(Date.now() + input.dueInMs),
      scheduledRetryAttempt: 1,
      scheduledRetryReason: "transient_failure",
      contextSnapshot: {
        issueId: input.issueId,
        taskId: input.issueId,
        taskKey: input.issueId,
        wakeReason: "transient_failure_retry",
        retryOfRunId: failedRunId,
        retryReason: "transient_failure",
        ...(input.extraContext ?? {}),
      },
    });
    if (input.status === "scheduled_retry") {
      // Mirror heartbeat.ts's scheduling receipt on the failed parent. This
      // remains historical evidence after the retry starts or finishes.
      await db.insert(heartbeatRunEvents).values({
        companyId: input.companyId, runId: failedRunId, agentId: input.agentId,
        seq: 1, eventType: "lifecycle", stream: "system", level: "warn",
        message: "Scheduled bounded retry 1/3 for fixture",
        payload: { retryRunId, scheduledRetryAt: new Date(Date.now() + input.dueInMs).toISOString() },
      });
    }
    await db.update(agentWakeupRequests).set({ runId: retryRunId }).where(eq(agentWakeupRequests.id, retryWakeId));
    return retryRunId;
  }

  /** The MER-605 shape: in_progress issue whose execution lock is the assignee's parked retry. */
  async function seedParkedRetry(input: {
    issueStatus?: string;
    retryStatus?: "scheduled_retry" | "queued" | "running";
    retryOwner?: "assignee" | "other";
    extraContext?: Record<string, unknown>;
  } = {}) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: issuePrefix(companyId),
      requireBoardApprovalForNewAgents: false,
    });
    const { agentId } = await seedAgent(companyId, "Keely");
    const { agentId: otherAgentId, busyRunId: otherBusyRunId } = await seedAgent(companyId, "Marin");
    const humanUserId = randomUUID();
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: humanUserId,
      status: "active",
      membershipRole: "owner",
    });
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Provider quota hit",
      status: input.issueStatus ?? "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    const retryAgentId = input.retryOwner === "other" ? otherAgentId : agentId;
    const retryRunId = await seedRetryRun({
      companyId,
      agentId: retryAgentId,
      issueId,
      status: input.retryStatus ?? "scheduled_retry",
      dueInMs: 2 * 60 * 60 * 1000,
      extraContext: input.extraContext,
    });
    await db
      .update(issues)
      .set({
        executionRunId: retryRunId,
        executionLockedAt: new Date(),
        executionAgentNameKey: retryAgentId === agentId ? "keely" : "marin",
      })
      .where(eq(issues.id, issueId));
    const [retryBefore] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retryRunId));
    const services = buildHostServices(
      db,
      "plugin-record-id",
      "mercury.agent-bridge",
      createEventBusStub(),
      undefined,
      { heartbeatRuntimeEnv: {} },
    );
    return { companyId, agentId, otherAgentId, otherBusyRunId, humanUserId, issueId, retryRunId, retryBefore: retryBefore!, services };
  }

  const interactionContext = () => ({
    interactionId: randomUUID(),
    interactionStatus: "accepted",
    interactionKind: "request_confirmation",
  });

  async function run(runId: string) {
    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    return row!;
  }

  async function issueStatus(issueId: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    return row?.status;
  }

  async function commentWake(agentId: string, commentId: string) {
    const rows = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    return rows.find((row) => (row.payload as Record<string, unknown> | null)?.commentId === commentId);
  }

  async function decisions(issueId: string) {
    const rows = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.scheduled_retry_retry_now")));
    return rows.map((row) => ({ actorType: row.actorType, ...(row.details as Record<string, any>) }));
  }

  async function forwardEvents(commentId: string) {
    return db
      .select()
      .from(heartbeatRunEvents)
      .where(sql`${heartbeatRunEvents.payload}->>'commentId' = ${commentId} and ${heartbeatRunEvents.payload} ? 'humanCommentRetryNow'`);
  }

  async function recoveryHolds() {
    return db.select().from(issueRecoveryActions);
  }

  async function runCount(agentId: string) {
    const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    return rows.length;
  }

  function expectStillParked(
    after: typeof heartbeatRuns.$inferSelect,
    before: typeof heartbeatRuns.$inferSelect,
  ) {
    expect(after.status).toBe(before.status);
    expect(after.scheduledRetryAt?.getTime()).toBe(before.scheduledRetryAt?.getTime());
  }

  async function checkerRows() {
    const result = await db.execute(sql.raw(checker.QUERY.replace("$1::timestamptz", "'2026-01-01T00:00:00Z'::timestamptz")));
    return (result as unknown as Array<Record<string, unknown>>).map((row) => ({ ...row }));
  }

  it("starts the parked retry now, carrying the comment, with no new run and no recovery hold", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    const runsBefore = await runCount(agentId);

    const comment = await services.issues.createComment({
      issueId,
      companyId,
      body: "Try again. I added usage credits.",
      actorUserId: humanUserId,
    });
    expect(comment).toMatchObject({ authorType: "user", authorUserId: humanUserId });

    // The comment's wake still lands in the parked run (no duplicate run) ...
    const wake = await commentWake(agentId, comment.id);
    expect(wake).toMatchObject({ status: "coalesced", runId: retryRunId, requestedByActorType: "user" });
    expect(await runCount(agentId)).toBe(runsBefore);

    // ... and that run is promoted now instead of in two hours.
    const promoted = await run(retryRunId);
    expect(promoted.status).toBe("queued");
    expect(promoted.scheduledRetryAt!.getTime()).toBeLessThanOrEqual(Date.now());
    const ctx = promoted.contextSnapshot as Record<string, unknown>;
    expect(ctx.sourceCommentId ?? ctx.wakeCommentId ?? ctx.commentId).toBe(comment.id);
    expect(ctx).toMatchObject({ retryNowRequestedByActorType: "user", retryNowRequestedByActorId: humanUserId, retryNowCommentId: comment.id });

    // The issue keeps its state; nothing needs reconciling.
    expect(await issueStatus(issueId)).toBe("in_progress");
    expect(await recoveryHolds()).toHaveLength(0);

    expect(await decisions(issueId)).toEqual([
      expect.objectContaining({ actorType: "plugin", source: "plugin_human_comment", commentId: comment.id, outcome: "promoted", runId: retryRunId, issueStatus: "in_progress" }),
    ]);
    const events = await forwardEvents(comment.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.runId).toBe(retryRunId);
    expect((events[0]!.payload as any).humanCommentRetryNow).toEqual({ issueStatusUnderLock: "in_progress", runIdUnderLock: retryRunId });
  });

  it("pins why the board route's cancel-and-rewake is not ported: on this release it opens a reconciliation hold that parks the comment", async () => {
    const { agentId, issueId, retryRunId } = await seedParkedRetry();
    const heartbeat = heartbeatService(db);
    // What cancelScheduledRetrySupersededByComment + the route's status change do.
    await heartbeat.cancelRun(retryRunId);
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
    const holds = await recoveryHolds();
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ cause: "legacy_execution_requires_reconciliation", sourceIssueId: issueId, status: "active" });
    const commentId = randomUUID();
    await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId, commentId, mutation: "comment" },
      requestedByActorType: "user",
      requestedByActorId: randomUUID(),
      contextSnapshot: { issueId, taskId: issueId, wakeCommentId: commentId, wakeReason: "issue_commented" },
    });
    const wake = await commentWake(agentId, commentId);
    expect(wake?.status).toBe("deferred_issue_execution");
    expect((wake?.payload as Record<string, any>).executionWait?.recoveryActionId).toBe(holds[0]!.id);
  });

  it("starts a parked retry that carries an interaction continuation; the reply, deferred behind it, is not merged", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry({ extraContext: interactionContext() });
    const comment = await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    const wake = await commentWake(agentId, comment.id);
    expect(wake?.status).toBe("deferred_issue_execution");
    const promoted = await run(retryRunId);
    expect(promoted.status).toBe("queued");
    expect((promoted.contextSnapshot as any).sourceCommentId).toBeUndefined();
    expect(await decisions(issueId)).toEqual([expect.objectContaining({ outcome: "promoted", runId: retryRunId, issueStatus: "in_progress" })]);
    expect(await recoveryHolds()).toHaveLength(0);
  });

  it("starts an unlocked parked retry (no execution lock on the issue)", async () => {
    const { companyId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    await db.update(issues).set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null }).where(eq(issues.id, issueId));
    await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    expect((await run(retryRunId)).status).toBe("queued");
  });

  it("starts the run the comment coalesced into, not another parked retry of the same agent", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    const other = await seedRetryRun({ companyId, agentId, issueId, status: "scheduled_retry", dueInMs: 30 * 60 * 1000 });
    const otherBefore = await run(other);
    await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    expect((await run(retryRunId)).status).toBe("queued");
    expectStillParked(await run(other), otherBefore);
  });

  it("race: a retry committed after the wake cannot redirect the start", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    let other = "";
    hooks.afterWake = async () => {
      other = await seedRetryRun({ companyId, agentId, issueId, status: "scheduled_retry", dueInMs: 4 * 60 * 60 * 1000 });
    };
    const comment = await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    expect(other).not.toBe("");
    expect((await run(retryRunId)).status).toBe("queued");
    expect((await run(other)).status).toBe("scheduled_retry");
    expect((await run(other)).scheduledRetryAt!.getTime()).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
    expect((await forwardEvents(comment.id)).map((e) => e.runId)).toEqual([retryRunId]);
  });

  it("race: an issue moved out of in_progress after the wake is not started", async () => {
    const { companyId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry();
    hooks.afterWake = async () => {
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
    };
    await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    expectStillParked(await run(retryRunId), retryBefore);
    expect(hooks.promoteCalls).toBe(0);
    expect(await decisions(issueId)).toEqual([
      expect.objectContaining({ outcome: "skipped", reason: "issue_not_in_progress", issueStatus: "in_review", runId: retryRunId }),
    ]);
  });

  it("race: an assignee change after the wake is not started", async () => {
    const { companyId, otherAgentId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry();
    hooks.afterWake = async () => {
      await db.update(issues).set({ assigneeAgentId: otherAgentId }).where(eq(issues.id, issueId));
    };
    await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    expectStillParked(await run(retryRunId), retryBefore);
    expect(hooks.promoteCalls).toBe(0);
    expect(await decisions(issueId)).toEqual([expect.objectContaining({ outcome: "skipped", reason: "assignee_changed" })]);
  });

  it("race: another run taking the issue's execution after the wake blocks the start", async () => {
    const { companyId, humanUserId, issueId, retryRunId, retryBefore, otherBusyRunId, services } = await seedParkedRetry();
    hooks.afterWake = async () => {
      await db.update(issues).set({ executionRunId: otherBusyRunId }).where(eq(issues.id, issueId));
    };
    await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    expectStillParked(await run(retryRunId), retryBefore);
    expect(hooks.promoteCalls).toBe(0);
    expect(await decisions(issueId)).toEqual([expect.objectContaining({ outcome: "skipped", reason: "execution_held_by_another_run" })]);
  });

  it("refuses to choose between parked retries when the reply did not coalesce into one", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry({ extraContext: interactionContext() });
    const other = await seedRetryRun({ companyId, agentId, issueId, status: "scheduled_retry", dueInMs: 30 * 60 * 1000 });
    const otherBefore = await run(other);
    await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    expectStillParked(await run(retryRunId), retryBefore);
    expectStillParked(await run(other), otherBefore);
    expect(hooks.promoteCalls).toBe(0);
    expect(await decisions(issueId)).toEqual([expect.objectContaining({ outcome: "skipped", reason: "ambiguous_parked_retries" })]);
  });

  it("refuses a run the reply coalesced into that is no longer parked under the lock", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    const other = await seedRetryRun({ companyId, agentId, issueId, status: "scheduled_retry", dueInMs: 30 * 60 * 1000 });
    const otherBefore = await run(other);
    hooks.afterWake = async () => {
      await db.update(heartbeatRuns).set({ status: "queued" }).where(eq(heartbeatRuns.id, retryRunId));
    };
    await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    expect(hooks.promoteCalls).toBe(0);
    expectStillParked(await run(other), otherBefore);
    expect(await decisions(issueId)).toEqual([expect.objectContaining({ outcome: "skipped", reason: "coalesced_run_no_longer_parked" })]);
  });

  it("leaves a queued or running retry alone (the comment rides it): stopping or restarting a live run stays the board's", async () => {
    for (const retryStatus of ["queued", "running"] as const) {
      const { companyId, agentId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry({ retryStatus });
      // A second, parked retry exists too: the comment must not start it.
      const parked = await seedRetryRun({ companyId, agentId, issueId, status: "scheduled_retry", dueInMs: 30 * 60 * 1000 });
      const parkedBefore = await run(parked);
      await services.issues.createComment({ issueId, companyId, body: "Any news?", actorUserId: humanUserId });
      expectStillParked(await run(retryRunId), retryBefore);
      expectStillParked(await run(parked), parkedBefore);
      // 1120: a comment on a task whose run is RUNNING is delivered to that run as a queued comment, so the wake no
      // longer names it and the decision reads "held by another run". Same outcome: nothing starts (MER-2653).
      expect(await decisions(issueId)).toEqual([expect.objectContaining({ outcome: "skipped", issueStatus: "in_progress",
        reason: retryStatus === "queued" ? "comment_delivered_by_run" : "execution_held_by_another_run" })]);
      expect(hooks.promoteCalls).toBe(0);
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, retryRunId));
    }
  });

  it("never starts another agent's unlocked parked retry on the issue", async () => {
    const { companyId, agentId, otherAgentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    // The assignee has no parked retry; the previous owner still has one, unlocked.
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, retryRunId));
    await db.update(issues).set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null }).where(eq(issues.id, issueId));
    const foreign = await seedRetryRun({ companyId, agentId: otherAgentId, issueId, status: "scheduled_retry", dueInMs: 30 * 60 * 1000 });
    const foreignBefore = await run(foreign);
    await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    // Paperclip's own admission retires the previous owner's run before the
    // decision (as in the reassigned case below); it is never started for them.
    expect((await run(foreign)).status).not.toBe("queued");
    expect((await run(foreign)).scheduledRetryAt?.getTime()).toBe(foreignBefore.scheduledRetryAt?.getTime());
    expect(await decisions(issueId)).toEqual([]);
    expect(hooks.promoteCalls).toBe(0);
    expect(agentId).not.toBe(otherAgentId);
  });

  it("leaves a retry owned by another agent alone (the issue was reassigned)", async () => {
    const { companyId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry({ retryOwner: "other" });
    await services.issues.createComment({ issueId, companyId, body: "Any news?", actorUserId: humanUserId });
    // Paperclip's own wake admission retires the previous owner's execution
    // (unchanged by MER-612, same on the base); it is never promoted for them.
    expect((await run(retryRunId)).status).not.toBe("queued");
    expect(await decisions(issueId)).toEqual([]);
    expect(hooks.promoteCalls).toBe(0);
  });

  it("records, and does not start, a parked retry on an issue that is not in_progress", async () => {
    for (const status of ["in_review", "blocked", "todo"]) {
      const { companyId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry({ issueStatus: status });
      await services.issues.createComment({ issueId, companyId, body: "Any news?", actorUserId: humanUserId });
      expectStillParked(await run(retryRunId), retryBefore);
      expect(await issueStatus(issueId)).toBe(status);
      expect(await decisions(issueId)).toEqual([expect.objectContaining({ outcome: "skipped", reason: "issue_not_in_progress", issueStatus: status })]);
    }
    expect(hooks.promoteCalls).toBe(0);
  });

  it("does nothing for an agent-attributed plugin comment", async () => {
    const { companyId, agentId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry();
    const comment = await services.issues.createComment({ issueId, companyId, body: "status note", authorAgentId: agentId });
    expect(comment.authorAgentId).toBe(agentId);
    expectStillParked(await run(retryRunId), retryBefore);
    expect(await decisions(issueId)).toEqual([]);
    expect(hooks.promoteCalls).toBe(0);
  });

  it("viewers and suspended members cannot comment, so cannot start anything", async () => {
    const { companyId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry();
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(eq(companyMemberships.principalId, humanUserId));
    await expect(services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId })).rejects.toThrow("viewer");
    await db.update(companyMemberships).set({ membershipRole: "owner", status: "suspended" }).where(eq(companyMemberships.principalId, humanUserId));
    await expect(services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId })).rejects.toThrow("not an active");
    expectStillParked(await run(retryRunId), retryBefore);
    expect(hooks.promoteCalls).toBe(0);
  });

  it("the ordinary retry gate still decides at promotion (a paused agent is suppressed)", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    hooks.afterWake = async () => {
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
    };
    const comment = await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    expect(comment.authorUserId).toBe(humanUserId);
    expect((await run(retryRunId)).status).toBe("cancelled");
    expect(await decisions(issueId)).toEqual([expect.objectContaining({ outcome: "gate_suppressed", runId: retryRunId })]);
  });

  it("keeps an in_progress issue with no scheduled retry as it was", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, retryRunId));
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    const comment = await services.issues.createComment({ issueId, companyId, body: "Thanks", actorUserId: humanUserId });
    expect(await issueStatus(issueId)).toBe("in_progress");
    expect(await decisions(issueId)).toEqual([]);
    expect(hooks.promoteCalls).toBe(0);
    expect((await commentWake(agentId, comment.id))?.status).toBe("queued");
  });

  it("keeps the comment when the promotion fails; the run is left due for the scheduler", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    hooks.promoteMode = "throw";
    const comment = await services.issues.createComment({ issueId, companyId, body: "Try again", actorUserId: humanUserId });
    expect(comment).toMatchObject({ authorUserId: humanUserId, body: "Try again" });
    expect(hooks.promoteCalls).toBe(1);
    const after = await run(retryRunId);
    expect(after.status).toBe("scheduled_retry");
    expect(after.scheduledRetryAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await issueStatus(issueId)).toBe("in_progress");
    expect((await commentWake(agentId, comment.id))?.runId).toBe(retryRunId);
    expect(await forwardEvents(comment.id)).toHaveLength(1);
  });

  it("checker (exact SQL): deliberate exclusions are listed, not flagged; a deferred interaction reply is in scope", async () => {
    for (const status of ["in_review", "blocked", "todo"]) {
      const { companyId, humanUserId, issueId, services } = await seedParkedRetry({ issueStatus: status });
      await services.issues.createComment({ issueId, companyId, body: "Any news?", actorUserId: humanUserId });
    }
    const deferred = await seedParkedRetry({ extraContext: interactionContext() });
    const deferredComment = await deferred.services.issues.createComment({
      issueId: deferred.issueId, companyId: deferred.companyId, body: "try", actorUserId: deferred.humanUserId,
    });
    const rows = await checkerRows();
    const sixMinLater = (row: Record<string, unknown>) => new Date(row.wake_at as string).getTime() + 6 * 60 * 1000;
    const classified = rows.map((row) => [row.comment_id, checker.classify(row, sixMinLater(row), 5 * 60 * 1000, 60 * 60 * 1000)]);
    const byKind = (kind: string) => classified.filter(([, c]) => c && c[0] === kind);
    expect(byKind("excluded")).toHaveLength(3);
    expect(byKind("excluded").map(([, c]) => c[1].decision.issueStatusUnderLock).sort()).toEqual(["blocked", "in_review", "todo"]);
    const deferredRow = classified.find(([id]) => id === deferredComment.id);
    expect(deferredRow?.[1]?.[0]).toBe("capacity_wait"); // brought forward; the saturated agent has not started it
    expect(deferredRow?.[1]?.[1]).toMatchObject({ wakeStatus: "deferred_issue_execution", broughtForward: true });
    const report = checker.report(rows, Date.now() + 6 * 60 * 1000, 5 * 60 * 1000, 60 * 60 * 1000, "2026-01-01T00:00:00Z");
    expect(report.flagged).toBe(0);
  });

  it("checker (exact SQL): an already-queued retry was never parked at reply arrival", async () => {
    const f = await seedParkedRetry({ retryStatus: "queued" });
    const c = await f.services.issues.createComment({ issueId: f.issueId, companyId: f.companyId, body: "any news", actorUserId: f.humanUserId });
    expect((await run(f.retryRunId)).status).toBe("queued");
    expect(hooks.promoteCalls).toBe(0);
    expect(await decisions(f.issueId)).toHaveLength(0);
    const row = (await checkerRows()).find((r) => r.comment_id === c.id)!;
    expect(row.parked_run_id).toBeNull();
    expect(checker.classify(row, new Date(row.wake_at as string).getTime() + 6 * 60000, 5 * 60000, 60 * 60000)).toBeNull();
  });

  it("checker (exact SQL): real promotion before the reply excludes queued and later completed retries", async () => {
    const f = await seedParkedRetry();
    await db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(Date.now() - 60000) }).where(eq(heartbeatRuns.id, f.retryRunId));
    await heartbeatService(db).promoteDueScheduledRetries();
    expect((await run(f.retryRunId)).status).toBe("queued");
    hooks.promoteCalls = 0;
    const c = await f.services.issues.createComment({ issueId: f.issueId, companyId: f.companyId, body: "any news", actorUserId: f.humanUserId });
    expect(hooks.promoteCalls).toBe(0);
    expect(await decisions(f.issueId)).toHaveLength(0);
    let row = (await checkerRows()).find((r) => r.comment_id === c.id)!;
    expect(row.parked_run_id).toBeNull();
    const t = new Date(row.wake_at as string).getTime();
    await db.update(heartbeatRuns).set({ status: "succeeded", startedAt: new Date(t + 30000), finishedAt: new Date(t + 60000) }).where(eq(heartbeatRuns.id, f.retryRunId));
    row = (await checkerRows()).find((r) => r.comment_id === c.id)!;
    expect(row.parked_run_id).toBeNull();
    expect(checker.classify(row, t + 6 * 60000, 5 * 60000, 60 * 60000)).toBeNull();
  });

  it("checker (exact SQL): genuinely parked replies remain in scope after promotion and completion", async () => {
    const f = await seedParkedRetry();
    const c = await f.services.issues.createComment({ issueId: f.issueId, companyId: f.companyId, body: "try", actorUserId: f.humanUserId });
    expect((await run(f.retryRunId)).status).toBe("queued");
    let row = (await checkerRows()).find((r) => r.comment_id === c.id)!;
    expect(row.parked_run_id).toBe(f.retryRunId);
    const t = new Date(row.wake_at as string).getTime();
    await db.update(heartbeatRuns).set({ status: "succeeded", startedAt: new Date(t + 30000), finishedAt: new Date(t + 60000) }).where(eq(heartbeatRuns.id, f.retryRunId));
    // Drop the fix-specific receipts: scheduler lifecycle evidence alone must
    // preserve completed historical retries, including pre-install misses.
    await db.delete(heartbeatRunEvents).where(sql`${heartbeatRunEvents.payload}->>'commentId' = ${c.id}`);
    await db.delete(activityLog).where(sql`${activityLog.details}->>'commentId' = ${c.id} and ${activityLog.action} = 'issue.scheduled_retry_retry_now'`);
    row = (await checkerRows()).find((r) => r.comment_id === c.id)!;
    expect(row.parked_run_id).toBe(f.retryRunId);
    expect(checker.classify(row, t + 6 * 60000, 5 * 60000, 60 * 60000)[0]).toBe("served");
    await db.update(heartbeatRuns).set({ startedAt: new Date(t + 83 * 60000), finishedAt: new Date(t + 84 * 60000) }).where(eq(heartbeatRuns.id, f.retryRunId));
    row = (await checkerRows()).find((r) => r.comment_id === c.id)!;
    expect(checker.classify(row, t + 120 * 60000, 5 * 60000, 60 * 60000)[0]).toBe("unjudged");
  });

  it("checker (exact SQL): a reply the fix never decided on is flagged; one started within grace is served", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    hooks.promoteMode = "throw";
    const comment = await services.issues.createComment({ issueId, companyId, body: "try", actorUserId: humanUserId });
    // Drop the fix's own evidence: this is what a pre-install reply looks like.
    await db.delete(heartbeatRunEvents).where(sql`${heartbeatRunEvents.payload}->>'commentId' = ${comment.id}`);
    let row = (await checkerRows()).find((r) => r.comment_id === comment.id)!;
    const t = new Date(row.wake_at as string).getTime();
    expect(checker.classify(row, t + 6 * 60 * 1000, 5 * 60 * 1000, 60 * 60 * 1000)[0]).toBe("unjudged");
    await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(t + 30_000) }).where(eq(heartbeatRuns.id, retryRunId));
    row = (await checkerRows()).find((r) => r.comment_id === comment.id)!;
    expect(checker.classify(row, t + 6 * 60 * 1000, 5 * 60 * 1000, 60 * 60 * 1000)[0]).toBe("served");
    expect(agentId).toBeTruthy();
  });
});
