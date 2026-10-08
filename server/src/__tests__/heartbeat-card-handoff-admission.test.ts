import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRunEvents,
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
import { documentService } from "../services/documents.ts";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.ts";
import { runningProcesses } from "../adapters/index.ts";

// MER-370: Keely's worker run on MER-366 created a sanity card addressed to
// Marin (plan revision 1) and then a comment that @-mentioned Marin about that
// same card. Marin is not the issue's assignee, so each wake became its own
// queued run and his two slots started both (runs 806e2802 and 0b309145): two
// full reviews of one revision, one committed verdict and one 409.
//
// The rule under test: a card addressed to an agent and its handoff (a comment
// by the card's creator that mentions that agent) are one review request.
// "Substantive review admission" is observed as an adapter execution whose wake
// presents the pending card; "feedback delivery" as the comment id in the
// executed wake payload (`paperclipWake.commentIds`). Each adapter execution is
// held open on a per-run gate, so overlap is measured, not inferred.

type Gate = { entered: Promise<void>; enter: () => void; release: () => void; released: Promise<void> };
const gates = vi.hoisted(() => new Map<string, unknown>());
const afterRelease = vi.hoisted(() => new Map<string, () => Promise<void>>());
// Set while a test tears down: any run started from then on finishes at once.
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
    `Skipping embedded Postgres card handoff tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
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

type ExecInput = {
  runId: string;
  agent: { id: string };
  context: Record<string, unknown> & { issueId?: string; paperclipWake?: { commentIds?: string[] } };
};

describeEmbeddedPostgres("one review per named card and its handoff (MER-370)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const calls = () => mockAdapterExecute.mock.calls.map(([input]) => input as ExecInput);
  const callsFor = (runId: string) => calls().filter((input) => input.runId === runId);
  // Executions whose wake presents this card: the substantive review admissions.
  const reviewsOf = (interactionId: string) =>
    calls().filter((input) => input.context?.interactionId === interactionId);
  const deliveredIn = (runId: string) => callsFor(runId)[0]?.context?.paperclipWake?.commentIds ?? [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-card-handoff-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, {
      runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
    });
    await ensureIssueRelationsTable(db);
  }, 20_000);

  beforeEach(() => {
    teardown.draining = false;
    mockAdapterExecute.mockImplementation(async (input: ExecInput) => {
      const gate = gateFor(input.runId);
      gate.enter();
      if (teardown.draining) gate.release();
      await gate.released;
      await afterRelease.get(input.runId)?.();
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "MER-370 card handoff test run.",
        provider: "test",
        model: "test-model",
      };
    });
  });

  afterEach(async () => {
    teardown.draining = true;
    let idlePolls = 0;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      for (const gate of gates.values()) (gate as Gate).release();
      const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
      if (!runs.some((run) => run.status === "queued" || run.status === "running")) {
        idlePolls += 1;
        if (idlePolls >= 3) break;
      } else {
        idlePolls = 0;
        await heartbeat.resumeQueuedRuns();
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await heartbeat.drainActiveRunExecutions();
    gates.clear();
    afterRelease.clear();
    mockAdapterExecute.mockReset();
    runningProcesses.clear();
    await truncateFixture(db);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  // ---- fixture -----------------------------------------------------------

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

  // Marin's live heartbeat policy: two slots (agents.yaml, Riley's approval).
  async function seedAgent(companyId: string, name: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name,
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2 } },
      permissions: {},
    });
    return agentId;
  }

  async function seedIssue(companyId: string, assigneeAgentId: string, title = "Worker keeps the issue while Marin sanity-checks its plan") {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title, status: "in_review", priority: "medium", assigneeAgentId });
    return issueId;
  }

  async function writePlan(issueId: string, workerId: string, body: string, baseRevisionId?: string) {
    const { document } = await documentService(db).upsertIssueDocument({
      issueId, key: "plan", title: "Install plan", format: "markdown", body, createdByAgentId: workerId,
      ...(baseRevisionId ? { baseRevisionId } : {}),
    });
    return document;
  }

  // Card 1940c56c: request_confirmation bound to an exact plan revision,
  // `anyone`, wake_assignee, addressed to the reviewer, created by the worker.
  async function seedCard(input: {
    companyId: string; issueId: string; workerId: string; addresseeAgentId: string;
    document: { id: string; latestRevisionId: string | null; latestRevisionNumber: number | null };
  }) {
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId: input.companyId,
      issueId: input.issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "anyone",
      effectiveResolverPolicy: "anyone",
      resolverPolicyProvenance: "inherited",
      title: "Sanity-check the install plan",
      createdByAgentId: input.workerId,
      addresseeAgentId: input.addresseeAgentId,
      payload: {
        version: 1,
        prompt: `Sanity-check plan revision ${input.document.latestRevisionNumber} before it goes to Riley?`,
        target: {
          type: "issue_document",
          issueId: input.issueId,
          key: "plan",
          documentId: input.document.id,
          revisionId: input.document.latestRevisionId,
          revisionNumber: input.document.latestRevisionNumber,
        },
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
    companyId: string; agentId: string; issueId: string;
    contextSnapshot: Record<string, unknown>; createdAt: Date; reason?: string;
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
        wakeupRequestId: heartbeatRuns.wakeupRequestId,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0]!);
  }

  async function settledRun(runId: string) {
    for (let attempt = 0; attempt < 160; attempt += 1) {
      const run = await runRow(runId);
      if (run && run.status !== "queued" && run.status !== "running") return run;
      await heartbeat.resumeQueuedRuns();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`run ${runId} did not settle`);
  }

  // A claim that meets row-lock contention with a run that has just started
  // is deferred to the next scheduler pass (the live server ticks; tests do
  // not). Every wait below therefore ticks the scheduler as the server would.
  async function started(runId: string, ms = 8_000) {
    const deadline = Date.now() + ms;
    let entered = false;
    void gateFor(runId).entered.then(() => { entered = true; });
    while (!entered) {
      if (Date.now() > deadline) throw new Error(`run ${runId} never started`);
      await heartbeat.resumeQueuedRuns();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // Tick the scheduler a few times, then report whether a run is still held.
  async function stillWaiting(runId: string) {
    for (let pass = 0; pass < 3; pass += 1) {
      await heartbeat.resumeQueuedRuns();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const run = await runRow(runId);
    return run.status === "queued" && run.startedAt === null && callsFor(runId).length === 0;
  }

  async function card(interactionId: string) {
    return db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId)).then((rows) => rows[0]!);
  }

  async function wake(wakeupRequestId: string | null) {
    if (!wakeupRequestId) return null;
    return db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId)).then((rows) => rows[0] ?? null);
  }

  async function handoffEvents(runId: string) {
    const rows = await db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    return rows.map((row) => (row.payload as Record<string, unknown> | null)?.cardHandoffCoalesced).filter(Boolean);
  }

  function reject(companyId: string, issueId: string, interactionId: string, agentId: string, runId: string) {
    return issueThreadInteractionService(db).rejectInteraction(
      { id: issueId, companyId },
      interactionId,
      { reason: "Changes requested: rotate one key holder at a time." },
      { agentId, runId },
    );
  }

  async function mentionRunFor(agentId: string, commentId: string) {
    return db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.agentId, agentId),
        sql`${heartbeatRuns.contextSnapshot}->'wakeCommentIds' ? ${commentId}`,
      ))
      .then((rows) => rows[0]?.id ?? null);
  }

  async function fixture() {
    const companyId = await seedCompany();
    const workerId = await seedAgent(companyId, "Keely");
    const marinId = await seedAgent(companyId, "Marin");
    const issueId = await seedIssue(companyId, workerId);
    const plan = await writePlan(issueId, workerId, "# Install plan\n\nRevision 1.");
    const interactionId = await seedCard({ companyId, issueId, workerId, addresseeAgentId: marinId, document: plan });
    const handoffId = await seedComment(
      companyId, issueId, workerId,
      "I've sent the one-card install plan to @Marin for his sanity check before it goes to Riley.",
    );
    return { companyId, workerId, marinId, issueId, plan, interactionId, handoffId };
  }

  // ---- the observed pair, both arrival orders -----------------------------

  it.each([
    ["card first, handoff second (MER-366's order)", 0, 34_000],
    ["handoff first, card second", 1_000, 0],
  ])("%s: one review, and the handoff's comment is delivered in it", async (_name, cardOffset, handoffOffset) => {
    const { companyId, marinId, issueId, interactionId, handoffId } = await fixture();
    const t0 = Date.now() - 60_000;
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0 + cardOffset),
    });
    const handoffRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, handoffId),
      createdAt: new Date(t0 + handoffOffset), reason: "issue_execution_promoted",
    });
    afterRelease.set(cardRunId, async () => { await reject(companyId, issueId, interactionId, marinId, cardRunId); });

    await heartbeat.resumeQueuedRuns();
    await started(cardRunId);
    gateFor(cardRunId).release();
    expect(await settledRun(cardRunId)).toMatchObject({ status: "succeeded" });
    const handoff = await settledRun(handoffRunId);

    // One substantive review admission, and it carried the handoff's comment.
    expect(calls()).toHaveLength(1);
    expect(reviewsOf(interactionId).map((input) => input.runId)).toEqual([cardRunId]);
    expect(deliveredIn(cardRunId)).toContain(handoffId);
    // The handoff run never started; its wake is recorded as part of the review.
    expect(handoff).toMatchObject({ status: "cancelled", errorCode: "card_handoff_coalesced", startedAt: null });
    expect(await wake(handoff.wakeupRequestId)).toMatchObject({ status: "coalesced", runId: cardRunId });
    expect(await handoffEvents(cardRunId)).toEqual([{ interactionId, runIds: [handoffRunId], commentIds: [handoffId] }]);
    // Exactly one decision, made by that review.
    expect((await card(interactionId)).status).toBe("rejected");
  }, 30_000);

  it("a handoff run already running when the card arrives is the review: the card run is then cancelled unstarted", async () => {
    const { companyId, marinId, issueId, interactionId, handoffId } = await fixture();
    const handoffRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, handoffId), createdAt: new Date(Date.now() - 2_000),
    });
    await heartbeat.resumeQueuedRuns();
    await started(handoffRunId);
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(),
    });
    expect(await stillWaiting(cardRunId)).toBe(true);

    afterRelease.set(handoffRunId, async () => { await reject(companyId, issueId, interactionId, marinId, handoffRunId); });
    gateFor(handoffRunId).release();
    expect(await settledRun(handoffRunId)).toMatchObject({ status: "succeeded" });
    const cardRun = await settledRun(cardRunId);
    expect(cardRun).toMatchObject({ status: "cancelled", startedAt: null });
    expect(callsFor(cardRunId)).toHaveLength(0);
    expect(calls()).toHaveLength(1);
    expect((await card(interactionId)).status).toBe("rejected");
    // A late second decision is still refused by the existing exact-once gate.
    await expect(reject(companyId, issueId, interactionId, marinId, handoffRunId)).rejects.toThrow();
  }, 30_000);

  it("a card the running handoff run did not answer is still reviewed, after it", async () => {
    const { companyId, marinId, issueId, interactionId, handoffId } = await fixture();
    const handoffRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, handoffId), createdAt: new Date(Date.now() - 2_000),
    });
    await heartbeat.resumeQueuedRuns();
    await started(handoffRunId);
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(),
    });
    expect(await stillWaiting(cardRunId)).toBe(true);
    gateFor(handoffRunId).release();
    expect(await settledRun(handoffRunId)).toMatchObject({ status: "succeeded" });
    await started(cardRunId);
    gateFor(cardRunId).release();
    expect(await settledRun(cardRunId)).toMatchObject({ status: "succeeded" });
    expect(reviewsOf(interactionId).map((input) => input.runId)).toEqual([cardRunId]);
  }, 30_000);

  // ---- genuine new feedback ----------------------------------------------

  it("a new correction posted during the review is held, then delivered after it, not as a second review", async () => {
    const { companyId, workerId, marinId, issueId, interactionId } = await fixture();
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(Date.now() - 1_000),
    });
    afterRelease.set(cardRunId, async () => { await reject(companyId, issueId, interactionId, marinId, cardRunId); });
    await heartbeat.resumeQueuedRuns();
    await started(cardRunId);

    const correctionId = await seedComment(
      companyId, issueId, workerId,
      "@Marin correction: step 10 must rotate one key holder at a time, not all thirteen.",
    );
    // The exact addWakeup call routes/issues.ts makes for an @-mention.
    await heartbeat.wakeup(marinId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_comment_mentioned",
      payload: { issueId, commentId: correctionId },
      requestedByActorType: "agent",
      requestedByActorId: workerId,
      contextSnapshot: {
        issueId, taskId: issueId, commentId: correctionId, wakeCommentId: correctionId,
        wakeReason: "issue_comment_mentioned", source: "comment.mention",
      },
    });
    // Held while the review runs: either deferred behind the run that now
    // holds the issue (Paperclip's own path for a wake that arrives while the
    // agent is running on the issue) or queued and held by the claim.
    const early = await mentionRunFor(marinId, correctionId);
    if (early) expect(await stillWaiting(early)).toBe(true);
    else {
      expect(await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, marinId), sql`${agentWakeupRequests.payload}->>'commentId' = ${correctionId}`))
        .then((rows) => rows.map((row) => row.status))).toEqual(["deferred_issue_execution"]);
    }
    expect(calls()).toHaveLength(1);

    gateFor(cardRunId).release();
    const cardRun = await settledRun(cardRunId);
    let queuedFollowUp: string | null = null;
    for (let attempt = 0; attempt < 80 && !queuedFollowUp; attempt += 1) {
      queuedFollowUp = await mentionRunFor(marinId, correctionId);
      if (!queuedFollowUp) { await heartbeat.resumeQueuedRuns(); await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    expect(queuedFollowUp).not.toBeNull();
    await started(queuedFollowUp!);
    gateFor(queuedFollowUp!).release();
    const followUp = await settledRun(queuedFollowUp!);

    expect(followUp.status).toBe("succeeded");
    expect(followUp.startedAt!.getTime()).toBeGreaterThanOrEqual(cardRun.finishedAt!.getTime());
    expect(deliveredIn(queuedFollowUp!)).toContain(correctionId);
    // The follow-up is not admitted as the card's review: one review of it.
    expect(reviewsOf(interactionId).map((input) => input.runId)).toEqual([cardRunId]);
    expect(callsFor(queuedFollowUp!)[0]!.context.interactionId).toBeUndefined();
  }, 30_000);

  it("a mention of the reviewer by someone other than the card's creator is not folded into the review", async () => {
    const { companyId, marinId, issueId, interactionId } = await fixture();
    const vascoId = await seedAgent(companyId, "Vasco");
    const auditNoteId = await seedComment(companyId, issueId, vascoId, "@Marin the audit found a second issue in step 12.");
    const t0 = Date.now() - 60_000;
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const noteRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, auditNoteId), createdAt: new Date(t0 + 1_000),
    });
    await heartbeat.resumeQueuedRuns();
    await started(cardRunId);
    await started(noteRunId);
    expect(deliveredIn(noteRunId)).toContain(auditNoteId);
    expect(deliveredIn(cardRunId)).not.toContain(auditNoteId);
  }, 30_000);

  it("a handoff belongs to the pending card, not to a newer card that is already answered", async () => {
    const { companyId, workerId, marinId, issueId, plan, interactionId, handoffId } = await fixture();
    const answeredCardId = await seedCard({ companyId, issueId, workerId, addresseeAgentId: marinId, document: plan });
    await db.update(issueThreadInteractions)
      .set({ status: "accepted", resolvedAt: new Date(), createdAt: new Date(Date.now() + 5_000) })
      .where(eq(issueThreadInteractions.id, answeredCardId));
    const t0 = Date.now() - 60_000;
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const handoffRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, handoffId), createdAt: new Date(t0 + 1_000),
    });
    await heartbeat.resumeQueuedRuns();
    await started(cardRunId);
    expect(deliveredIn(cardRunId)).toContain(handoffId);
    expect(await runRow(handoffRunId)).toMatchObject({ status: "cancelled", errorCode: "card_handoff_coalesced" });
    expect(calls()).toHaveLength(1);
  }, 30_000);

  // ---- revisions, staleness, withdrawal ------------------------------------

  it("a fresh revision with a new card gets its own review; the answered one is not reviewed again", async () => {
    const { companyId, workerId, marinId, issueId, plan, interactionId, handoffId } = await fixture();
    const t0 = Date.now() - 120_000;
    const firstRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, handoffId), createdAt: new Date(t0 + 1_000),
    });
    afterRelease.set(firstRunId, async () => { await reject(companyId, issueId, interactionId, marinId, firstRunId); });
    await heartbeat.resumeQueuedRuns();
    await started(firstRunId);
    gateFor(firstRunId).release();
    await settledRun(firstRunId);

    const revision2 = await writePlan(issueId, workerId, "# Install plan\n\nRevision 2.", plan.latestRevisionId!);
    const secondCardId = await seedCard({ companyId, issueId, workerId, addresseeAgentId: marinId, document: revision2 });
    const secondHandoffId = await seedComment(companyId, issueId, workerId, "Revision 2 is up for @Marin's sanity check.");
    const secondRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, secondCardId), createdAt: new Date(t0 + 60_000),
    });
    const secondHandoffRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, secondHandoffId), createdAt: new Date(t0 + 61_000),
    });
    await started(secondRunId);
    gateFor(secondRunId).release();
    await settledRun(secondRunId);

    expect(reviewsOf(interactionId).map((input) => input.runId)).toEqual([firstRunId]);
    expect(reviewsOf(secondCardId).map((input) => input.runId)).toEqual([secondRunId]);
    expect(deliveredIn(secondRunId)).toContain(secondHandoffId);
    expect(await settledRun(secondHandoffRunId)).toMatchObject({ status: "cancelled", errorCode: "card_handoff_coalesced" });
    expect(calls()).toHaveLength(2);
  }, 30_000);

  it("a card made stale by a new plan revision is not reviewed; its handoff comment is still delivered", async () => {
    const { companyId, workerId, marinId, issueId, plan, interactionId, handoffId } = await fixture();
    const t0 = Date.now() - 60_000;
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const handoffRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, handoffId), createdAt: new Date(t0 + 1_000),
    });
    const revision2 = await writePlan(issueId, workerId, "# Install plan\n\nRevision 2.", plan.latestRevisionId!);
    await issueThreadInteractionService(db).expireStaleRequestConfirmationsForIssueDocument(
      { id: issueId, companyId },
      { id: revision2.id, key: "plan", latestRevisionId: revision2.latestRevisionId, latestRevisionNumber: revision2.latestRevisionNumber },
      { agentId: workerId },
    );
    expect((await card(interactionId)).status).not.toBe("pending");

    await heartbeat.resumeQueuedRuns();
    await started(handoffRunId);
    gateFor(handoffRunId).release();
    expect(await settledRun(cardRunId)).toMatchObject({ status: "cancelled", startedAt: null });
    expect(await settledRun(handoffRunId)).toMatchObject({ status: "succeeded" });
    expect(reviewsOf(interactionId)).toHaveLength(0);
    expect(deliveredIn(handoffRunId)).toContain(handoffId);
  }, 30_000);

  it.each(["withdrawn", "expired"])(
    "a card %s while its run is held behind the handoff run is never started",
    async (change) => {
      const { companyId, workerId, marinId, issueId, interactionId, handoffId } = await fixture();
      const handoffRunId = await seedQueuedRun({
        companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, handoffId), createdAt: new Date(Date.now() - 2_000),
      });
      await heartbeat.resumeQueuedRuns();
      await started(handoffRunId);
      const cardRunId = await seedQueuedRun({
        companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(),
      });
      expect(await stillWaiting(cardRunId)).toBe(true);
      if (change === "withdrawn") {
        await issueThreadInteractionService(db).withdrawInteraction(
          { id: issueId, companyId }, interactionId, { reason: "MER-370 fixture" }, { agentId: workerId },
        );
      } else {
        await db.update(issueThreadInteractions).set({ status: "expired", resolvedAt: new Date() })
          .where(eq(issueThreadInteractions.id, interactionId));
      }
      gateFor(handoffRunId).release();
      expect(await settledRun(cardRunId)).toMatchObject({ status: "cancelled", startedAt: null });
      expect(callsFor(cardRunId)).toHaveLength(0);
    },
    30_000,
  );

  // ---- what must stay as it is --------------------------------------------

  it("keeps distinct reviewers: a card for Marin and a mention of Vasco on the same issue run side by side", async () => {
    const { companyId, workerId, marinId, issueId, interactionId } = await fixture();
    const vascoId = await seedAgent(companyId, "Vasco");
    const vascoCommentId = await seedComment(companyId, issueId, workerId, "@Vasco please audit the plan's rotation scope.");
    const t0 = Date.now() - 60_000;
    const marinRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const vascoRunId = await seedQueuedRun({
      companyId, agentId: vascoId, issueId, contextSnapshot: mentionContext(issueId, vascoCommentId), createdAt: new Date(t0 + 1_000),
    });
    await heartbeat.resumeQueuedRuns();
    await started(marinRunId);
    await started(vascoRunId);
    expect((await runRow(marinRunId)).status).toBe("running");
    expect((await runRow(vascoRunId)).status).toBe("running");
  }, 30_000);

  it("keeps distinct cards: two pending cards for the same reviewer each get their own review, side by side", async () => {
    const { companyId, workerId, marinId, issueId, plan, interactionId } = await fixture();
    const secondCardId = await seedCard({ companyId, issueId, workerId, addresseeAgentId: marinId, document: plan });
    const t0 = Date.now() - 60_000;
    const firstRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const secondRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, secondCardId), createdAt: new Date(t0 + 1_000),
    });
    await heartbeat.resumeQueuedRuns();
    await started(firstRunId);
    await started(secondRunId);
    expect(reviewsOf(interactionId).map((input) => input.runId)).toEqual([firstRunId]);
    expect(reviewsOf(secondCardId).map((input) => input.runId)).toEqual([secondRunId]);
  }, 30_000);

  it("keeps cross-ticket capacity: another issue's run takes the second slot while the handoff joins the review", async () => {
    const { companyId, marinId, issueId, interactionId, handoffId } = await fixture();
    const otherIssueId = await seedIssue(companyId, marinId, "Marin's own request on another ticket");
    const t0 = Date.now() - 60_000;
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const handoffRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, handoffId), createdAt: new Date(t0 + 1_000),
    });
    const otherRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId: otherIssueId,
      contextSnapshot: { issueId: otherIssueId, taskId: otherIssueId, taskKey: otherIssueId, wakeReason: "issue_assigned", source: "issue.assigned" },
      createdAt: new Date(t0 + 2_000),
    });
    await heartbeat.resumeQueuedRuns();
    await started(cardRunId);
    await started(otherRunId);
    expect((await runRow(cardRunId)).status).toBe("running");
    expect((await runRow(otherRunId)).status).toBe("running");
    expect(await runRow(handoffRunId)).toMatchObject({ status: "cancelled", errorCode: "card_handoff_coalesced" });
    expect(deliveredIn(cardRunId)).toContain(handoffId);
  }, 30_000);
});
