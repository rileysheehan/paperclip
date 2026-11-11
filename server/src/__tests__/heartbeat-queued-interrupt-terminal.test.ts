import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

// A saved queued-comment interrupt is retried by the periodic resumeQueuedRuns
// selector. On an issue that admission can never accept (cancelled, done,
// backlog, reassigned) each retry was refused and left one skipped receipt per
// tick: 13,726 receipts from one interrupt on a cancelled issue (MER-807).

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Queued interrupt test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres queued-interrupt terminal tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function ensureIssueRelationsTable(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "issue_relations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "company_id" uuid NOT NULL,
      "issue_id" uuid NOT NULL,
      "related_issue_id" uuid NOT NULL,
      "type" text NOT NULL,
      "created_by_agent_id" uuid,
      "created_by_user_id" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `));
}

async function cleanupFixture(db: ReturnType<typeof createDb>) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await db.execute(sql.raw(`
        UPDATE "heartbeat_runs" SET "wakeup_request_id" = NULL;
        UPDATE "agent_wakeup_requests" SET "run_id" = NULL;
        TRUNCATE TABLE
          "company_skills",
          "issue_comments",
          "issue_relations",
          "issue_tree_holds",
          "issues",
          "heartbeat_run_events",
          "cost_events",
          "activity_log",
          "heartbeat_runs",
          "agent_wakeup_requests",
          "agent_runtime_state",
          "agents",
          "companies"
        RESTART IDENTITY CASCADE
      `));
      return;
    } catch (error) {
      const isLateCommentRace = error instanceof Error &&
        error.message.includes("issue_comments_issue_id_issues_id_fk");
      if (!isLateCommentRace || attempt === 9) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

const INTERRUPT_ACTOR = "riley-user";

describeEmbeddedPostgres("periodic retry of a saved queued-comment interrupt", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-queued-interrupt-terminal-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
    await ensureIssueRelationsTable(db);
  }, 20_000);

  afterEach(async () => {
    mockAdapterExecute.mockReset();
    mockAdapterExecute.mockImplementation(async () => ({ exitCode: 0, signal: null, timedOut: false,
      errorMessage: null, summary: "Queued interrupt test run.", provider: "test", model: "test-model" }));
    runningProcesses.clear();
    await heartbeat.drainActiveRunExecutions().catch(() => undefined);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
      if (!runs.some((run) => run.status === "queued" || run.status === "running")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await cleanupFixture(db);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    // 2026.1106.0 authorizes every run through its responsible user (RESPONSIBLE_USER_UNAVAILABLE otherwise): the
    // company default, and the interrupting user for the run its click resumes. Seed both as active members, as
    // upstream's heartbeat fixtures do.
    const users = ["responsible-user", INTERRUPT_ACTOR];
    await db.insert(authUsers).values(users.map((id) => ({
      id, name: "Fixture user", email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    }))).onConflictDoNothing();
    await db.insert(companyMemberships).values(users.map((principalId) => ({
      companyId, principalId, principalType: "user", status: "active", membershipRole: "member",
    })));
    return companyId;
  }

  async function seedAgent(companyId: string, name: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId, name, role: "engineer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    return agentId;
  }

  /**
   * The live row shape (MER-95): an agent's handoff wake parked behind the
   * outgoing run, later marked by a user's Interrupt click.
   */
  async function seedInterruptQueue(input: {
    companyId: string; agentId: string; handoffAgentId: string; status: string; title?: string;
  }) {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: input.companyId, title: input.title ?? "Interrupted handoff",
      status: input.status, assigneeAgentId: input.agentId });
    const [comment] = await db.insert(issueComments).values({
      companyId: input.companyId, issueId, authorAgentId: input.handoffAgentId, body: "Over to you",
    }).returning();
    const interruptedRunId = randomUUID();
    const [queue] = await db.insert(agentWakeupRequests).values({
      companyId: input.companyId, agentId: input.agentId, source: "assignment", triggerDetail: "system",
      reason: "issue_assigned", status: "deferred_issue_execution",
      requestedByActorType: "agent", requestedByActorId: input.handoffAgentId,
      requestedAt: new Date(Date.now() - 3_600_000), updatedAt: new Date(Date.now() - 3_600_000),
      payload: {
        issueId, mutation: "update", commentId: comment!.id, interruptedRunId,
        executionWait: { reason: "execution_recovery", message: "Waiting for execution recovery. Your message is saved.", recoveryActionId: null },
        _paperclipWakeContext: {
          issueId, taskId: issueId, commentId: comment!.id, wakeReason: "issue_assigned", wakeSource: "assignment",
          wakeCommentId: comment!.id, wakeCommentIds: [comment!.id], interruptedRunId, wakeTriggerDetail: "system",
        },
        queuedCommentInterrupt: { actorId: INTERRUPT_ACTOR, requestedAt: new Date(Date.now() - 3_000_000).toISOString() },
      },
    }).returning();
    return { issueId, queueId: queue!.id, commentId: comment!.id };
  }

  const interruptReceipts = (queueId: string) => db.select().from(agentWakeupRequests)
    .where(eq(agentWakeupRequests.idempotencyKey, `queued-comment-interrupt:${queueId}`));
  const queueRow = async (queueId: string) =>
    (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, queueId)))[0]!;
  const runsFor = (agentId: string, issueId: string) => db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.agentId, agentId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`));

  /** One eligible scheduler cycle: every saved queue is past the 30 s retry cursor. */
  async function schedulerCycles(count: number) {
    for (let cycle = 0; cycle < count; cycle += 1) {
      await db.update(agentWakeupRequests).set({ updatedAt: new Date(Date.now() - 120_000) })
        .where(eq(agentWakeupRequests.status, "deferred_issue_execution"));
      await heartbeat.resumeQueuedRuns();
    }
  }

  /** The run finishes its work, so no ordinary continuation follows it. */
  function completeIssueOnRun(issueId: string) {
    mockAdapterExecute.mockImplementation(async () => {
      await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, issueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Delivered the saved input.",
        provider: "test", model: "test-model" };
    });
  }

  const stableQueueFields = (row: typeof agentWakeupRequests.$inferSelect) => ({
    status: row.status, reason: row.reason, source: row.source, triggerDetail: row.triggerDetail,
    requestedByActorType: row.requestedByActorType, requestedByActorId: row.requestedByActorId,
    requestedAt: row.requestedAt.toISOString(), payload: row.payload, runId: row.runId,
    claimedAt: row.claimedAt, finishedAt: row.finishedAt, idempotencyKey: row.idempotencyKey,
  });

  it.each(["cancelled"] as const)(
    "leaves a %s issue's interrupt queue intact and emits no receipt across scheduler cycles",
    async (status) => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, "Owner");
      const handoffAgentId = await seedAgent(companyId, "Previous owner");
      const { issueId, queueId, commentId } = await seedInterruptQueue({ companyId, agentId, handoffAgentId, status });
      const before = stableQueueFields(await queueRow(queueId));

      await schedulerCycles(3);

      expect(await interruptReceipts(queueId)).toHaveLength(0);
      expect(await runsFor(agentId, issueId)).toHaveLength(0);
      expect(mockAdapterExecute).not.toHaveBeenCalled();
      expect(stableQueueFields(await queueRow(queueId))).toEqual(before);
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue).toMatchObject({ status, assigneeAgentId: agentId, executionRunId: null });
      const [comment] = await db.select().from(issueComments).where(eq(issueComments.id, commentId));
      expect(comment).toMatchObject({ authorAgentId: handoffAgentId, body: "Over to you", deletedAt: null });
    },
  );

  // 2026.1110.0-beta.0 (upstream #19600 family) admits an INTERRUPTED queued comment on a done issue, so the retry
  // sweep, which offers only what admission could accept, now delivers it: once, never a second receipt (MER-2263).
  it("delivers a done issue's interrupt once, as admission now accepts it, and never offers it again", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    const handoffAgentId = await seedAgent(companyId, "Previous owner");
    const { queueId } = await seedInterruptQueue({ companyId, agentId, handoffAgentId, status: "done" });

    await schedulerCycles(3);
    await vi.waitFor(async () => {
      expect((await interruptReceipts(queueId)).map((r) => r.status)).toEqual(["completed"]);
    }, { timeout: 10_000 });
    const queue = await queueRow(queueId);
    expect(queue.status).not.toBe("deferred_issue_execution");
    expect(queue.runId).toBeTruthy();
    expect(mockAdapterExecute).toHaveBeenCalled();

    await schedulerCycles(3);
    expect(await interruptReceipts(queueId)).toHaveLength(1);
    expect((await queueRow(queueId)).runId).toBe(queue.runId);
  });

  it.each(["backlog", "reassigned"] as const)(
    "does not re-offer an interrupt the admission guard must refuse (%s)",
    async (shape) => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, "Owner");
      const handoffAgentId = await seedAgent(companyId, "Previous owner");
      const { issueId, queueId } = await seedInterruptQueue({
        companyId, agentId, handoffAgentId, status: shape === "backlog" ? "backlog" : "in_progress",
      });
      if (shape === "reassigned") {
        await db.update(issues).set({ assigneeAgentId: handoffAgentId }).where(eq(issues.id, issueId));
      }
      const before = stableQueueFields(await queueRow(queueId));

      await schedulerCycles(3);

      expect(await interruptReceipts(queueId)).toHaveLength(0);
      expect(await runsFor(agentId, issueId)).toHaveLength(0);
      expect(stableQueueFields(await queueRow(queueId))).toEqual(before);
    },
  );

  it.each(["todo", "in_progress", "in_review", "blocked"] as const)(
    "still continues an eligible %s interrupt once, delivering its saved comment",
    async (status) => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, "Owner");
      const handoffAgentId = await seedAgent(companyId, "Previous owner");
      const { issueId, queueId, commentId } = await seedInterruptQueue({ companyId, agentId, handoffAgentId, status });
      completeIssueOnRun(issueId);

      await schedulerCycles(1);
      await heartbeat.drainActiveRunExecutions();
      await schedulerCycles(2);
      await heartbeat.drainActiveRunExecutions();

      const runs = await runsFor(agentId, issueId);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.contextSnapshot).toMatchObject({ issueId, wakeCommentIds: [commentId], actorId: INTERRUPT_ACTOR });
      const receipts = await interruptReceipts(queueId);
      expect(receipts.filter((row) => row.status === "skipped")).toHaveLength(0);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({ requestedByActorType: "user", requestedByActorId: INTERRUPT_ACTOR });
      const queue = await queueRow(queueId);
      expect(queue.status).not.toBe("deferred_issue_execution");
      expect(queue.runId).toBe(runs[0]!.id);
    },
  );

  it("retries an eligible interrupt in the same cycle as an older terminal one", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    const otherAgentId = await seedAgent(companyId, "Other owner");
    const handoffAgentId = await seedAgent(companyId, "Previous owner");
    const terminal = await seedInterruptQueue({ companyId, agentId, handoffAgentId, status: "cancelled", title: "Cancelled" });
    const eligible = await seedInterruptQueue({ companyId, agentId: otherAgentId, handoffAgentId, status: "in_progress", title: "Open" });
    completeIssueOnRun(eligible.issueId);

    await schedulerCycles(1);
    await heartbeat.drainActiveRunExecutions();

    expect(await interruptReceipts(terminal.queueId)).toHaveLength(0);
    expect((await queueRow(terminal.queueId)).status).toBe("deferred_issue_execution");
    expect(await runsFor(otherAgentId, eligible.issueId)).toHaveLength(1);
    expect((await queueRow(eligible.queueId)).status).not.toBe("deferred_issue_execution");
  });

  it("keeps a terminal issue's queue so it resumes once the issue is reopened to its owner", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    const handoffAgentId = await seedAgent(companyId, "Previous owner");
    const { issueId, queueId, commentId } = await seedInterruptQueue({ companyId, agentId, handoffAgentId, status: "cancelled" });

    await schedulerCycles(2);
    expect(await interruptReceipts(queueId)).toHaveLength(0);

    await db.update(issues).set({ status: "todo", cancelledAt: null }).where(eq(issues.id, issueId));
    completeIssueOnRun(issueId);
    await schedulerCycles(1);
    await heartbeat.drainActiveRunExecutions();

    const runs = await runsFor(agentId, issueId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.contextSnapshot).toMatchObject({ wakeCommentIds: [commentId] });
  });

  it("keeps the admission guard: a direct resume on a cancelled issue is still refused with a receipt", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    const handoffAgentId = await seedAgent(companyId, "Previous owner");
    const { issueId, queueId } = await seedInterruptQueue({ companyId, agentId, handoffAgentId, status: "cancelled" });

    await heartbeat.resumeQueuedCommentInterrupt(companyId, queueId);

    const receipts = await interruptReceipts(queueId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ status: "skipped", reason: "issue_state_guard_mismatch",
      payload: expect.objectContaining({ heartbeatSkip: expect.objectContaining({ actualStatus: "cancelled" }) }) });
    expect(await runsFor(agentId, issueId)).toHaveLength(0);
    expect((await queueRow(queueId)).status).toBe("deferred_issue_execution");
  });
});
