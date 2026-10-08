import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.ts";
import { runningProcesses } from "../adapters/index.ts";

// MER-370: Keely's worker run on MER-366 created a sanity card addressed to
// Marin and then a comment that @-mentioned Marin about that same card. Marin
// is not the issue's assignee, so neither wake took the issue execution lock:
// each became its own queued run, and Marin's two slots started both 0.3 s
// apart (runs 806e2802 and 0b309145). Both reviewed the same plan revision and
// ran the same 114 tests; one rejection committed and the other got 409.
// These tests drive the real heartbeat claim with the stored shapes of those
// two runs and hold each adapter execution open, so overlap is observable.

type Gate = { entered: Promise<void>; enter: () => void; release: () => void; released: Promise<void> };
const gates = vi.hoisted(() => new Map<string, unknown>());
const afterRelease = vi.hoisted(() => new Map<string, () => Promise<void>>());
const active = vi.hoisted(() => ({ now: new Map<string, number>(), max: new Map<string, number>() }));
// Set while a test tears down: any run started from then on (a recovery or
// continuation run the scheduler queues after the test) finishes at once.
const teardown = vi.hoisted(() => ({ draining: false }));

function gateFor(runId: string): Gate {
  let gate = gates.get(runId) as Gate | undefined;
  if (!gate) {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    gate = { entered, enter, release, released };
    gates.set(runId, gate);
  }
  return gate;
}

const mockAdapterExecute = vi.hoisted(() => vi.fn());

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
    `Skipping embedded Postgres same-issue admission tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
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

async function truncateFixture(db: ReturnType<typeof createDb>) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await db.execute(sql.raw(`
        TRUNCATE TABLE
          "company_skills",
          "issue_comments",
          "issue_documents",
          "document_revisions",
          "documents",
          "issue_relations",
          "issue_tree_holds",
          "issue_thread_interactions",
          "issues",
          "heartbeat_run_events",
          "cost_events",
          "activity_log",
          "agent_task_sessions",
          "heartbeat_runs",
          "agent_wakeup_requests",
          "agent_runtime_state",
          "agents",
          "companies"
        RESTART IDENTITY CASCADE
      `));
      return;
    } catch (error) {
      if (attempt === 9) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

describeEmbeddedPostgres("one execution per agent per issue (MER-370)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const callsFor = (runId: string) =>
    mockAdapterExecute.mock.calls.filter(([input]) => input?.runId === runId);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-same-issue-serial-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, {
      runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
    });
    await ensureIssueRelationsTable(db);
  }, 20_000);

  beforeEach(() => {
    teardown.draining = false;
    mockAdapterExecute.mockImplementation(async (input: {
      runId: string;
      agent: { id: string };
      context: { issueId?: string };
    }) => {
      const key = `${input.agent.id}:${input.context?.issueId ?? "-"}`;
      const now = (active.now.get(key) ?? 0) + 1;
      active.now.set(key, now);
      active.max.set(key, Math.max(active.max.get(key) ?? 0, now));
      const gate = gateFor(input.runId);
      gate.enter();
      if (teardown.draining) gate.release();
      try {
        await gate.released;
        await afterRelease.get(input.runId)?.();
      } finally {
        active.now.set(key, (active.now.get(key) ?? 1) - 1);
      }
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        sessionParams: { sessionId: `session-of-${input.runId}` },
        sessionDisplayId: `session-of-${input.runId}`,
        summary: "MER-370 same-issue admission test run.",
        provider: "test",
        model: "test-model",
      };
    });
  });

  afterEach(async () => {
    teardown.draining = true;
    for (const gate of gates.values()) (gate as Gate).release();
    let idlePolls = 0;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      for (const gate of gates.values()) (gate as Gate).release();
      const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
      if (!runs.some((run) => run.status === "queued" || run.status === "running")) {
        idlePolls += 1;
        if (idlePolls >= 3) break;
      } else {
        idlePolls = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await heartbeat.drainActiveRunExecutions();
    gates.clear();
    afterRelease.clear();
    active.now.clear();
    active.max.clear();
    mockAdapterExecute.mockReset();
    runningProcesses.clear();
    await truncateFixture(db);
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
    return companyId;
  }

  // Marin's live heartbeat policy: two slots, so one ticket's long review
  // does not hold another ticket (agents.yaml, Riley's approval).
  async function seedAgent(companyId: string, name: string, maxConcurrentRuns = 2) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name,
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns } },
      permissions: {},
    });
    return agentId;
  }

  async function seedIssue(companyId: string, assigneeAgentId: string, title = "Worker keeps the issue while Marin sanity-checks its plan") {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title,
      status: "in_review",
      priority: "medium",
      assigneeAgentId,
    });
    return issueId;
  }

  // Card 1940c56c: request_confirmation on plan revision 1, `anyone`,
  // wake_assignee, addressed to Marin, created by the worker.
  async function seedCard(companyId: string, issueId: string, workerId: string, addresseeAgentId: string) {
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "anyone",
      effectiveResolverPolicy: "anyone",
      resolverPolicyProvenance: "inherited",
      title: "Sanity-check the install plan",
      createdByAgentId: workerId,
      addresseeAgentId,
      payload: {
        version: 1,
        prompt: "Sanity-check plan revision 1 before it goes to Riley?",
      },
    });
    return interactionId;
  }

  async function seedComment(companyId: string, issueId: string, authorAgentId: string, body: string) {
    const commentId = randomUUID();
    await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorAgentId, body });
    return commentId;
  }

  // Stored context of card run 806e2802 (issue.interaction.created).
  function cardContext(issueId: string, interactionId: string) {
    return {
      source: "issue.interaction.created",
      taskId: issueId,
      issueId,
      taskKey: issueId,
      wakeReason: "interaction_pending",
      wakeSource: "automation",
      sourceRunId: null,
      interactionId,
      interactionKind: "request_confirmation",
      sourceCommentId: null,
      wakeTriggerDetail: "system",
    };
  }

  // Stored context of mention run 0b309145 (comment.mention, promoted from
  // behind the worker's own run).
  function mentionContext(issueId: string, commentId: string) {
    return {
      source: "comment.mention",
      taskId: issueId,
      issueId,
      taskKey: issueId,
      commentId,
      wakeReason: "issue_comment_mentioned",
      wakeSource: "automation",
      wakeCommentId: commentId,
      wakeCommentIds: [commentId],
      wakeTriggerDetail: "system",
    };
  }

  async function seedQueuedRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    contextSnapshot: Record<string, unknown>;
    createdAt: Date;
    reason?: string;
  }) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: input.companyId,
      agentId: input.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: input.reason ?? String(input.contextSnapshot.wakeReason),
      payload: {
        issueId: input.issueId,
        ...(input.contextSnapshot.interactionId ? { interactionId: input.contextSnapshot.interactionId } : {}),
        ...(input.contextSnapshot.commentId ? { commentId: input.contextSnapshot.commentId } : {}),
      },
      status: "queued",
      requestedAt: input.createdAt,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: input.contextSnapshot,
      createdAt: input.createdAt,
    });
    await db.update(agentWakeupRequests).set({ runId }).where(eq(agentWakeupRequests.id, wakeupRequestId));
    return runId;
  }

  async function runRow(runId: string) {
    return db
      .select({
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]!);
  }

  async function settledRun(runId: string) {
    for (let attempt = 0; attempt < 160; attempt += 1) {
      const run = await runRow(runId);
      if (run && run.status !== "queued" && run.status !== "running") return run;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`run ${runId} did not settle`);
  }

  // Bounded wait for a run's adapter execution to begin, so a run that never
  // starts fails its own test instead of timing out into the next one.
  async function started(runId: string, ms = 8_000) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        gateFor(runId).entered,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`run ${runId} never started`)), ms); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Let the scheduler finish its pass, then report whether a run started.
  async function stillWaiting(runId: string) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const run = await runRow(runId);
    return run.status === "queued" && run.startedAt === null && callsFor(runId).length === 0;
  }

  async function card(interactionId: string) {
    return db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId)).then((rows) => rows[0]!);
  }

  function reject(companyId: string, issueId: string, interactionId: string, agentId: string, runId: string) {
    return issueThreadInteractionService(db).rejectInteraction(
      { id: issueId, companyId },
      interactionId,
      { reason: "Changes requested: rotate one key holder at a time." },
      { agentId, runId },
    );
  }

  async function marinFixture() {
    const companyId = await seedCompany();
    const workerId = await seedAgent(companyId, "Keely");
    const marinId = await seedAgent(companyId, "Marin");
    const issueId = await seedIssue(companyId, workerId);
    const interactionId = await seedCard(companyId, issueId, workerId, marinId);
    const commentId = await seedComment(
      companyId, issueId, workerId,
      "I've sent the one-card install plan to @Marin for his sanity check before it goes to Riley.",
    );
    return { companyId, workerId, marinId, issueId, interactionId, commentId };
  }

  it("observed order, card then mention: one review at a time; the mention runs after it in the same task session", async () => {
    const { companyId, marinId, issueId, interactionId, commentId } = await marinFixture();
    const t0 = Date.now() - 60_000;
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const mentionRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, commentId),
      createdAt: new Date(t0 + 34_000), reason: "issue_execution_promoted",
    });
    // The card review answers the card; a later attempt on it must conflict.
    afterRelease.set(cardRunId, async () => { await reject(companyId, issueId, interactionId, marinId, cardRunId); });
    let lateAttempt: unknown = null;
    afterRelease.set(mentionRunId, async () => {
      lateAttempt = await reject(companyId, issueId, interactionId, marinId, mentionRunId).then(() => "committed", (error) => error);
    });

    await heartbeat.resumeQueuedRuns();
    await started(cardRunId);
    expect(await stillWaiting(mentionRunId)).toBe(true);

    gateFor(cardRunId).release();
    await started(mentionRunId);
    gateFor(mentionRunId).release();
    const cardRun = await settledRun(cardRunId);
    const mentionRun = await settledRun(mentionRunId);

    expect(cardRun.status).toBe("succeeded");
    expect(mentionRun.status).toBe("succeeded");
    expect(mentionRun.startedAt!.getTime()).toBeGreaterThanOrEqual(cardRun.finishedAt!.getTime());
    expect(active.max.get(`${marinId}:${issueId}`)).toBe(1);
    expect(callsFor(cardRunId)).toHaveLength(1);
    expect(callsFor(mentionRunId)).toHaveLength(1);
    // The mention is delivered, not dropped, and it resumes the review's session.
    const [mentionInput] = callsFor(mentionRunId)[0]!;
    expect(mentionInput.context.wakeCommentId).toBe(commentId);
    expect(mentionInput.runtime.sessionId).toBe(`session-of-${cardRunId}`);
    // Exactly one committed decision; the late attempt conflicts.
    expect((await card(interactionId)).status).toBe("rejected");
    expect(lateAttempt).toBeInstanceOf(Error);
    expect(String((lateAttempt as Error).message)).toMatch(/already|resolved|pending/i);
  }, 30_000);

  it("reverse order, mention then card: the card run waits, then is cancelled at claim once the review answered it", async () => {
    const { companyId, marinId, issueId, interactionId, commentId } = await marinFixture();
    const t0 = Date.now() - 60_000;
    const mentionRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, commentId), createdAt: new Date(t0),
    });
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0 + 1_000),
    });
    afterRelease.set(mentionRunId, async () => { await reject(companyId, issueId, interactionId, marinId, mentionRunId); });

    await heartbeat.resumeQueuedRuns();
    await started(mentionRunId);
    expect(await stillWaiting(cardRunId)).toBe(true);

    gateFor(mentionRunId).release();
    expect(await settledRun(mentionRunId)).toMatchObject({ status: "succeeded" });
    const cardRun = await settledRun(cardRunId);
    expect(cardRun.status).toBe("cancelled");
    expect(cardRun.startedAt).toBeNull();
    expect(callsFor(cardRunId)).toHaveLength(0);
    expect(active.max.get(`${marinId}:${issueId}`)).toBe(1);
    expect((await card(interactionId)).status).toBe("rejected");
  }, 30_000);

  it.each(["withdrawn", "expired"])(
    "a card %s while its run waits behind the agent's running run on the issue is never started",
    async (change) => {
      const { companyId, workerId, marinId, issueId, interactionId, commentId } = await marinFixture();
      const t0 = Date.now() - 60_000;
      const mentionRunId = await seedQueuedRun({
        companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, commentId), createdAt: new Date(t0),
      });
      const cardRunId = await seedQueuedRun({
        companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0 + 1_000),
      });

      await heartbeat.resumeQueuedRuns();
      await started(mentionRunId);
      expect(await stillWaiting(cardRunId)).toBe(true);
      if (change === "withdrawn") {
        await issueThreadInteractionService(db).withdrawInteraction(
          { id: issueId, companyId }, interactionId, { reason: "MER-370 fixture" }, { agentId: workerId },
        );
      } else {
        await db.update(issueThreadInteractions).set({ status: "expired", resolvedAt: new Date() })
          .where(eq(issueThreadInteractions.id, interactionId));
      }
      gateFor(mentionRunId).release();

      const cardRun = await settledRun(cardRunId);
      expect(cardRun.status).toBe("cancelled");
      expect(callsFor(cardRunId)).toHaveLength(0);
    },
    30_000,
  );

  it("2026.1005.0 (#14577): the route's own mention wake starts nothing; fresh feedback sent as a card is held, then served", async () => {
    const { companyId, workerId, marinId, issueId, interactionId, commentId } = await marinFixture();
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(Date.now() - 1_000),
    });
    afterRelease.set(cardRunId, async () => { await reject(companyId, issueId, interactionId, marinId, cardRunId); });
    await heartbeat.resumeQueuedRuns();
    await started(cardRunId);

    // The exact addWakeup call routes/issues.ts made for an @-mention before #14577: now refused outright, so a
    // card plus its explanatory mention can no longer start a second review (the MER-366 pair).
    const mentionRun = await heartbeat.wakeup(marinId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_comment_mentioned",
      payload: { issueId, commentId },
      requestedByActorType: "agent",
      requestedByActorId: workerId,
      contextSnapshot: {
        issueId, taskId: issueId, commentId, wakeCommentId: commentId,
        wakeReason: "issue_comment_mentioned", source: "comment.mention",
      },
    });
    expect(mentionRun).toBeNull();
    const byComment = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.agentId} = ${marinId} and ${heartbeatRuns.contextSnapshot}->>'wakeCommentId' = ${commentId}`);
    expect(byComment).toHaveLength(0);

    // Fresh feedback through the supported route: a second card addressed to the reviewer while it reviews.
    const feedbackCardId = await seedCard(companyId, issueId, workerId, marinId);
    const feedbackRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, feedbackCardId), createdAt: new Date(),
    });
    await heartbeat.resumeQueuedRuns();
    expect(await stillWaiting(feedbackRunId)).toBe(true);
    expect(active.max.get(`${marinId}:${issueId}`)).toBe(1);

    gateFor(cardRunId).release();
    const cardRun = await settledRun(cardRunId);
    await started(feedbackRunId);
    gateFor(feedbackRunId).release();
    const followUp = await settledRun(feedbackRunId);
    expect(followUp.status).toBe("succeeded");
    expect(followUp.startedAt!.getTime()).toBeGreaterThanOrEqual(cardRun.finishedAt!.getTime());
    expect(callsFor(feedbackRunId)[0]![0].context.interactionId).toBe(feedbackCardId);
    expect(active.max.get(`${marinId}:${issueId}`)).toBe(1);
  }, 30_000);

  it("keeps cross-ticket capacity: another issue's run takes the free slot while the same-issue run waits", async () => {
    const { companyId, workerId, marinId, issueId, interactionId, commentId } = await marinFixture();
    const otherIssueId = await seedIssue(companyId, marinId, "Marin's own request on another ticket");
    const t0 = Date.now() - 60_000;
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const mentionRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, commentId), createdAt: new Date(t0 + 1_000),
    });
    const otherRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId: otherIssueId,
      contextSnapshot: { issueId: otherIssueId, taskId: otherIssueId, taskKey: otherIssueId, wakeReason: "issue_assigned", source: "issue.assigned" },
      createdAt: new Date(t0 + 2_000),
    });
    void workerId;

    await heartbeat.resumeQueuedRuns();
    await started(cardRunId);
    await started(otherRunId);
    expect(await stillWaiting(mentionRunId)).toBe(true);
    expect((await runRow(cardRunId)).status).toBe("running");
    expect((await runRow(otherRunId)).status).toBe("running");

    gateFor(otherRunId).release();
    expect(await settledRun(otherRunId)).toMatchObject({ status: "succeeded" });
    // A freed slot still does not start a second run on the busy issue.
    expect(await stillWaiting(mentionRunId)).toBe(true);
    gateFor(cardRunId).release();
    await started(mentionRunId);
    gateFor(mentionRunId).release();
    expect(await settledRun(mentionRunId)).toMatchObject({ status: "succeeded" });
    expect(active.max.get(`${marinId}:${issueId}`)).toBe(1);
  }, 30_000);

  it("keeps distinct reviewers: a card for Marin and a card for Vasco on the same issue run side by side", async () => {
    const { companyId, workerId, marinId, issueId, interactionId } = await marinFixture();
    const vascoId = await seedAgent(companyId, "Vasco");
    const vascoCardId = await seedCard(companyId, issueId, workerId, vascoId);
    const t0 = Date.now() - 60_000;
    const marinRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const vascoRunId = await seedQueuedRun({
      companyId, agentId: vascoId, issueId, contextSnapshot: cardContext(issueId, vascoCardId), createdAt: new Date(t0 + 1_000),
    });

    await heartbeat.resumeQueuedRuns();
    await started(marinRunId);
    // A claim that meets lock contention with the run just started is deferred
    // to the next scheduler pass (live: the periodic tick). Model that tick;
    // the fix's guard never holds another agent's run, with or without it.
    for (let pass = 0; pass < 10 && callsFor(vascoRunId).length === 0; pass += 1) {
      await heartbeat.resumeQueuedRuns();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await started(vascoRunId);
    expect((await runRow(marinRunId)).status).toBe("running");
    expect((await runRow(vascoRunId)).status).toBe("running");
    gateFor(marinRunId).release();
    gateFor(vascoRunId).release();
    expect(await settledRun(marinRunId)).toMatchObject({ status: "succeeded" });
    expect(await settledRun(vascoRunId)).toMatchObject({ status: "succeeded" });
  }, 30_000);

  it("keeps distinct cards: a second pending card for the same agent on the issue is served after the first", async () => {
    const { companyId, workerId, marinId, issueId, interactionId } = await marinFixture();
    const secondCardId = await seedCard(companyId, issueId, workerId, marinId);
    const t0 = Date.now() - 60_000;
    const firstRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const secondRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, secondCardId), createdAt: new Date(t0 + 1_000),
    });
    afterRelease.set(firstRunId, async () => { await reject(companyId, issueId, interactionId, marinId, firstRunId); });

    await heartbeat.resumeQueuedRuns();
    await started(firstRunId);
    expect(await stillWaiting(secondRunId)).toBe(true);
    gateFor(firstRunId).release();
    await started(secondRunId);
    gateFor(secondRunId).release();
    expect(await settledRun(firstRunId)).toMatchObject({ status: "succeeded" });
    expect(await settledRun(secondRunId)).toMatchObject({ status: "succeeded" });
    expect(callsFor(secondRunId)).toHaveLength(1);
    expect(callsFor(secondRunId)[0]![0].context.interactionId).toBe(secondCardId);
  }, 30_000);

  it("a lone queued run on an issue with no running sibling starts at once", async () => {
    const { companyId, marinId, issueId, interactionId } = await marinFixture();
    const runId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(),
    });
    await heartbeat.resumeQueuedRuns();
    await started(runId);
    gateFor(runId).release();
    expect(await settledRun(runId)).toMatchObject({ status: "succeeded" });
  }, 30_000);
});
