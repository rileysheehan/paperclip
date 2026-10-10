// MER-612: a human comment relayed by a plugin (Mercury's agent bridge: Riley's
// Telegram reply) must start the assignee's parked scheduled retry now, as his
// board comment would, instead of coalescing into a retry that waits out a
// provider backoff.
//
// Live shape (MER-605, 2026-10-10): issue in_progress, its executionRunId is the
// assignee's `scheduled_retry` run (reason transient_failure, ~2 h out), and the
// bridge's `issue_commented` wake was stored `coalesced` into that run, which
// then kept its schedule.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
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

// Fault injection for the retry-now step only; every other heartbeat call is real.
const retryNowFault = vi.hoisted(() => ({ mode: "none" as "none" | "throw", calls: 0 }));
vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return {
    ...actual,
    heartbeatService: (...args: Parameters<typeof actual.heartbeatService>) => {
      const svc = actual.heartbeatService(...args);
      return {
        ...svc,
        retryScheduledRetryNow: async (...retryArgs: Parameters<typeof svc.retryScheduledRetryNow>) => {
          retryNowFault.calls += 1;
          if (retryNowFault.mode === "throw") throw new Error("injected retry-now failure");
          return svc.retryScheduledRetryNow(...retryArgs);
        },
      };
    },
  };
});

const { buildHostServices } = await import("../services/plugin-host-services.js");
const { heartbeatService } = await import("../services/heartbeat.js");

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
    retryNowFault.mode = "none";
    retryNowFault.calls = 0;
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
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: {},
    });
    return agentId;
  }

  async function seedRetryRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    status: "scheduled_retry" | "queued" | "running";
    dueInMs: number;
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
      },
    });
    await db.update(agentWakeupRequests).set({ runId: retryRunId }).where(eq(agentWakeupRequests.id, retryWakeId));
    return retryRunId;
  }

  /** The MER-605 shape: in_progress issue whose execution lock is the assignee's parked retry. */
  async function seedParkedRetry(input: {
    issueStatus?: string;
    retryStatus?: "scheduled_retry" | "queued" | "running";
    retryOwner?: "assignee" | "other";
  } = {}) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: issuePrefix(companyId),
      requireBoardApprovalForNewAgents: false,
    });
    const agentId = await seedAgent(companyId, "Keely");
    const otherAgentId = await seedAgent(companyId, "Marin");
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
    return { companyId, agentId, otherAgentId, humanUserId, issueId, retryRunId, retryBefore: retryBefore!, services };
  }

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

  async function retryNowActivity(issueId: string) {
    return db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.scheduled_retry_retry_now")));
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
    expect(ctx.retryNowRequestedByActorType).toBe("user");
    expect(ctx.retryNowRequestedByActorId).toBe(humanUserId);

    // The issue keeps its state; nothing needs reconciling.
    expect(await issueStatus(issueId)).toBe("in_progress");
    expect(await recoveryHolds()).toHaveLength(0);

    const activity = await retryNowActivity(issueId);
    expect(activity).toHaveLength(1);
    expect(activity[0]!.actorType).toBe("plugin");
    expect(activity[0]!.details).toMatchObject({ source: "plugin_human_comment", commentId: comment.id, outcome: "promoted" });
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

  it("leaves a queued or running retry alone: stopping or restarting a live run stays the board's", async () => {
    for (const retryStatus of ["queued", "running"] as const) {
      const { companyId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry({ retryStatus });
      await services.issues.createComment({ issueId, companyId, body: "Any news?", actorUserId: humanUserId });
      expectStillParked(await run(retryRunId), retryBefore);
      expect(await issueStatus(issueId)).toBe("in_progress");
      expect(await retryNowActivity(issueId)).toHaveLength(0);
      expect(retryNowFault.calls).toBe(0);
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, retryRunId));
    }
  });

  it("leaves a retry owned by another agent alone (the issue was reassigned)", async () => {
    const { companyId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry({ retryOwner: "other" });
    await services.issues.createComment({ issueId, companyId, body: "Any news?", actorUserId: humanUserId });
    // Paperclip's own wake admission retires the previous owner's execution
    // (unchanged by MER-612, same on the base); it is never promoted for them.
    expect((await run(retryRunId)).status).not.toBe("queued");
    expect(await retryNowActivity(issueId)).toHaveLength(0);
    expect(retryNowFault.calls).toBe(0);
  });

  it("leaves the retry alone when the issue is not in_progress (route parity)", async () => {
    for (const status of ["in_review", "blocked", "todo"]) {
      const { companyId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry({ issueStatus: status });
      await services.issues.createComment({ issueId, companyId, body: "Any news?", actorUserId: humanUserId });
      expectStillParked(await run(retryRunId), retryBefore);
      expect(await issueStatus(issueId)).toBe(status);
      expect(await retryNowActivity(issueId)).toHaveLength(0);
    }
    expect(retryNowFault.calls).toBe(0);
  });

  it("does nothing for an agent-attributed plugin comment", async () => {
    const { companyId, agentId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry();
    const comment = await services.issues.createComment({ issueId, companyId, body: "status note", authorAgentId: agentId });
    expect(comment.authorAgentId).toBe(agentId);
    expectStillParked(await run(retryRunId), retryBefore);
    expect(await retryNowActivity(issueId)).toHaveLength(0);
    expect(retryNowFault.calls).toBe(0);
  });

  it("refuses when the coalesced run is not the issue's current scheduled retry (two parked retries)", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry();
    // A second parked retry of the same agent on the issue, due sooner, so the
    // issue's current scheduled retry is not the run the comment coalesced into.
    const sooner = await seedRetryRun({ companyId, agentId, issueId, status: "scheduled_retry", dueInMs: 30 * 60 * 1000 });
    const soonerBefore = await run(sooner);
    const comment = await services.issues.createComment({ issueId, companyId, body: "Try again", actorUserId: humanUserId });
    expect((await commentWake(agentId, comment.id))?.runId).toBe(retryRunId);
    expectStillParked(await run(retryRunId), retryBefore);
    expectStillParked(await run(sooner), soonerBefore);
    expect(await retryNowActivity(issueId)).toHaveLength(0);
    expect(retryNowFault.calls).toBe(0);
  });

  it("keeps an in_progress issue with no scheduled retry as it was", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, services } = await seedParkedRetry();
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, retryRunId));
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    const comment = await services.issues.createComment({ issueId, companyId, body: "Thanks", actorUserId: humanUserId });
    expect(await issueStatus(issueId)).toBe("in_progress");
    expect(await retryNowActivity(issueId)).toHaveLength(0);
    expect(retryNowFault.calls).toBe(0);
    expect((await commentWake(agentId, comment.id))?.status).toBe("queued");
  });

  it("keeps the comment and the coalesced wake when starting the retry fails", async () => {
    const { companyId, agentId, humanUserId, issueId, retryRunId, retryBefore, services } = await seedParkedRetry();
    retryNowFault.mode = "throw";
    const comment = await services.issues.createComment({ issueId, companyId, body: "Try again", actorUserId: humanUserId });
    expect(comment).toMatchObject({ authorUserId: humanUserId, body: "Try again" });
    expect(retryNowFault.calls).toBe(1);
    expectStillParked(await run(retryRunId), retryBefore);
    expect(await issueStatus(issueId)).toBe("in_progress");
    expect(await retryNowActivity(issueId)).toHaveLength(0);
    expect((await commentWake(agentId, comment.id))?.runId).toBe(retryRunId);
  });
});
