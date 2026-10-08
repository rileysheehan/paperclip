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
// On Paperclip stable 2026.1005.0 (upstream #14577) a mention only annotates a
// comment: heartbeat.wakeup refuses `issue_comment_mentioned` before it creates
// a run or a wake, so the handoff never becomes a second review. This suite runs
// on 1005.0 plus Mercury's carried MER-309 addressee admission, with NO MER-370
// patch. Both wakes are made with the exact calls the routes make (the card's
// `interaction_pending` wake from routes/issues.ts, and the mention wake the
// pre-#14577 route made). "Review admission" is an adapter execution whose wake
// presents the card. Each execution is held on a per-run gate.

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

describeEmbeddedPostgres("MER-370 on 2026.1005.0 without a carried patch: a card and its handoff mention start one review", () => {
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

  // The addressee wake routes/issues.ts makes when a card is created (1005.0, line ~15873).
  function wakeForCard(agentId: string, issueId: string, interactionId: string, workerId: string) {
    return heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "interaction_pending",
      payload: {
        issueId, interactionId, interactionKind: "request_confirmation",
        sourceCommentId: null, sourceRunId: null, mutation: "interaction",
      },
      idempotencyKey: `interaction-pending:${interactionId}`,
      requestedByActorType: "agent",
      requestedByActorId: workerId,
      contextSnapshot: {
        issueId, taskId: issueId, interactionId, interactionKind: "request_confirmation",
        sourceCommentId: null, sourceRunId: null, wakeReason: "interaction_pending", source: "issue.interaction.created",
      },
    });
  }

  // The mention wake the route made before #14577 (MER-366's run 0b309145). 1005.0's
  // route no longer makes it; a legacy caller is refused here.
  function wakeForMention(agentId: string, issueId: string, commentId: string, workerId: string) {
    return heartbeat.wakeup(agentId, {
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
  }

  // Every run or wake row that refers to a comment.
  async function traceOf(commentId: string) {
    const runs = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.contextSnapshot}::text like ${"%" + commentId + "%"}`);
    const wakes = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.payload}::text like ${"%" + commentId + "%"}`);
    return { runs: runs.length, wakes: wakes.length };
  }

  async function holdSlot(companyId: string, agentId: string, title: string) {
    const otherIssueId = await seedIssue(companyId, agentId, title);
    const runId = await seedQueuedRun({
      companyId, agentId, issueId: otherIssueId,
      contextSnapshot: { issueId: otherIssueId, taskId: otherIssueId, taskKey: otherIssueId, wakeReason: "issue_assigned", source: "issue.assigned" },
      createdAt: new Date(Date.now() - 30_000),
    });
    return runId;
  }

  // A card wake for an issue whose execution another run holds is deferred
  // (`deferred_issue_execution`) and promoted when that run ends; find its run.
  async function runForCard(interactionId: string, ms = 8_000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(sql`${heartbeatRuns.contextSnapshot}->>'interactionId' = ${interactionId}`);
      if (rows[0]) return rows[0].id;
      await heartbeat.resumeQueuedRuns();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`no run for card ${interactionId}`);
  }

  async function wakeStatusFor(interactionId: string) {
    return db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.payload}->>'interactionId' = ${interactionId}`)
      .then((rows) => rows.map((row) => row.status));
  }

  // ---- the observed pair, both arrival orders -----------------------------

  it.each([
    ["card first, handoff second (MER-366's order)", "card"],
    ["handoff first, card second", "handoff"],
  ])("%s: one review execution, one decision; the mention makes no run and no wake", async (_name, first) => {
    const { companyId, workerId, marinId, issueId, interactionId, handoffId } = await fixture();
    let cardRun: Awaited<ReturnType<typeof wakeForCard>> = null;
    if (first === "handoff") expect(await wakeForMention(marinId, issueId, handoffId, workerId)).toBeNull();
    cardRun = await wakeForCard(marinId, issueId, interactionId, workerId);
    if (first === "card") expect(await wakeForMention(marinId, issueId, handoffId, workerId)).toBeNull();
    expect(cardRun).not.toBeNull();
    afterRelease.set(cardRun!.id, async () => { await reject(companyId, issueId, interactionId, marinId, cardRun!.id); });

    await started(cardRun!.id);
    gateFor(cardRun!.id).release();
    expect(await settledRun(cardRun!.id)).toMatchObject({ status: "succeeded" });
    for (let pass = 0; pass < 3; pass += 1) { await heartbeat.resumeQueuedRuns(); await new Promise((r) => setTimeout(r, 100)); }

    expect(calls()).toHaveLength(1);
    expect(reviewsOf(interactionId).map((input) => input.runId)).toEqual([cardRun!.id]);
    expect(await traceOf(handoffId)).toEqual({ runs: 0, wakes: 0 });
    // The explanatory comment stays on the thread the review reads.
    expect(await db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.id, handoffId))).toHaveLength(1);
    expect((await card(interactionId)).status).toBe("rejected");
    await expect(reject(companyId, issueId, interactionId, marinId, cardRun!.id)).rejects.toThrow();
  }, 30_000);

  // ---- Marin's negative control (revision 2 failed it) ----------------------

  it("a handoff naming older card A, with newer card B also pending: A and B each get their own review; the handoff joins neither", async () => {
    const { companyId, workerId, marinId, issueId, plan, interactionId: cardA } = await fixture();
    const cardB = await seedCard({ companyId, issueId, workerId, addresseeAgentId: marinId, document: plan });
    await db.update(issueThreadInteractions).set({ createdAt: new Date(Date.now() + 1_000) }).where(eq(issueThreadInteractions.id, cardB));
    const namesA = await seedComment(companyId, issueId, workerId,
      `@Marin please review card ${cardA} (plan revision ${plan.latestRevisionNumber}) only; card ${cardB} is separate.`);

    await wakeForCard(marinId, issueId, cardA, workerId);
    await wakeForCard(marinId, issueId, cardB, workerId);
    expect(await wakeForMention(marinId, issueId, namesA, workerId)).toBeNull();
    const runA = await runForCard(cardA);
    await started(runA);
    expect(await wakeStatusFor(cardB)).toEqual(["deferred_issue_execution"]);
    gateFor(runA).release();
    await settledRun(runA);
    const runB = await runForCard(cardB);
    await started(runB);

    expect(reviewsOf(cardA).map((input) => input.runId)).toEqual([runA]);
    expect(reviewsOf(cardB).map((input) => input.runId)).toEqual([runB]);
    expect(deliveredIn(runA)).not.toContain(namesA);
    expect(deliveredIn(runB)).not.toContain(namesA);
    expect(await traceOf(namesA)).toEqual({ runs: 0, wakes: 0 });
    expect(calls()).toHaveLength(2);
  }, 30_000);

  // ---- fresh feedback, revisions, staleness --------------------------------

  it("fresh feedback during the review, sent as a card, is held and then reviewed on its own; sent only as a mention it wakes nothing", async () => {
    const { companyId, workerId, marinId, issueId, plan, interactionId } = await fixture();
    await wakeForCard(marinId, issueId, interactionId, workerId);
    const reviewRun = await runForCard(interactionId);
    await started(reviewRun);

    const correctionCard = await seedCard({ companyId, issueId, workerId, addresseeAgentId: marinId, document: plan });
    await wakeForCard(marinId, issueId, correctionCard, workerId);
    const mentionOnly = await seedComment(companyId, issueId, workerId, "@Marin correction: step 10 rotates one key holder at a time.");
    expect(await wakeForMention(marinId, issueId, mentionOnly, workerId)).toBeNull();
    expect(await wakeStatusFor(correctionCard)).toEqual(["deferred_issue_execution"]);

    gateFor(reviewRun).release();
    const review = await settledRun(reviewRun);
    const correctionRun = await runForCard(correctionCard);
    await started(correctionRun);
    expect((await runRow(correctionRun)).startedAt!.getTime()).toBeGreaterThanOrEqual(review.finishedAt!.getTime());
    expect(reviewsOf(interactionId).map((input) => input.runId)).toEqual([reviewRun]);
    expect(reviewsOf(correctionCard).map((input) => input.runId)).toEqual([correctionRun]);
    expect(await traceOf(mentionOnly)).toEqual({ runs: 0, wakes: 0 });
  }, 30_000);

  it("a new plan revision with a new card gets its own review; the answered card is not reviewed again", async () => {
    const { companyId, workerId, marinId, issueId, plan, interactionId, handoffId } = await fixture();
    const first = await wakeForCard(marinId, issueId, interactionId, workerId);
    expect(await wakeForMention(marinId, issueId, handoffId, workerId)).toBeNull();
    afterRelease.set(first!.id, async () => { await reject(companyId, issueId, interactionId, marinId, first!.id); });
    await started(first!.id);
    gateFor(first!.id).release();
    await settledRun(first!.id);

    const revision2 = await writePlan(issueId, workerId, "# Install plan\n\nRevision 2.", plan.latestRevisionId!);
    const secondCard = await seedCard({ companyId, issueId, workerId, addresseeAgentId: marinId, document: revision2 });
    const secondHandoff = await seedComment(companyId, issueId, workerId, "Revision 2 is up for @Marin's sanity check.");
    const second = await wakeForCard(marinId, issueId, secondCard, workerId);
    expect(await wakeForMention(marinId, issueId, secondHandoff, workerId)).toBeNull();
    await started(second!.id);

    expect(reviewsOf(interactionId).map((input) => input.runId)).toEqual([first!.id]);
    expect(reviewsOf(secondCard).map((input) => input.runId)).toEqual([second!.id]);
    expect(calls()).toHaveLength(2);
  }, 30_000);

  it("a card made stale by a new revision while its run waits for a slot is never reviewed; other tickets keep both slots", async () => {
    const { companyId, workerId, marinId, issueId, plan, interactionId } = await fixture();
    const busy1 = await holdSlot(companyId, marinId, "Marin's own ticket 1");
    const busy2 = await holdSlot(companyId, marinId, "Marin's own ticket 2");
    await heartbeat.resumeQueuedRuns();
    await started(busy1);
    await started(busy2);

    const cardRun = await wakeForCard(marinId, issueId, interactionId, workerId);
    expect(await stillWaiting(cardRun!.id)).toBe(true);
    const revision2 = await writePlan(issueId, workerId, "# Install plan\n\nRevision 2.", plan.latestRevisionId!);
    await issueThreadInteractionService(db).expireStaleRequestConfirmationsForIssueDocument(
      { id: issueId, companyId },
      { id: revision2.id, key: "plan", latestRevisionId: revision2.latestRevisionId, latestRevisionNumber: revision2.latestRevisionNumber },
      { agentId: workerId },
    );
    expect((await card(interactionId)).status).not.toBe("pending");

    gateFor(busy1).release();
    expect(await settledRun(cardRun!.id)).toMatchObject({ status: "cancelled", startedAt: null });
    expect(reviewsOf(interactionId)).toHaveLength(0);
  }, 30_000);

  // ---- what must stay as it is --------------------------------------------

  it("keeps distinct reviewers and cross-ticket capacity: Marin's other ticket runs beside his review; Vasco's card is reviewed once, after it", async () => {
    const { companyId, workerId, marinId, issueId, plan, interactionId } = await fixture();
    const vascoId = await seedAgent(companyId, "Vasco");
    const vascoCard = await seedCard({ companyId, issueId, workerId, addresseeAgentId: vascoId, document: plan });
    await wakeForCard(marinId, issueId, interactionId, workerId);
    await wakeForCard(vascoId, issueId, vascoCard, workerId);
    const otherRun = await holdSlot(companyId, marinId, "Marin's own ticket");
    const marinRun = await runForCard(interactionId);
    await started(marinRun);
    await started(otherRun);
    // A second agent's card on an issue whose execution the first reviewer holds
    // waits for it (deferred, then promoted): reviewed once, after Marin.
    expect(await wakeStatusFor(vascoCard)).toEqual(["deferred_issue_execution"]);
    gateFor(marinRun).release();
    await settledRun(marinRun);
    const vascoRun = await runForCard(vascoCard);
    await started(vascoRun);
    expect(reviewsOf(interactionId).map((input) => input.runId)).toEqual([marinRun]);
    expect(reviewsOf(vascoCard).map((input) => input.runId)).toEqual([vascoRun]);
  }, 30_000);

  // ---- the upgrade boundary -------------------------------------------------

  it("a mention run already queued before the upgrade is still claimed: the install must start with none queued", async () => {
    const { companyId, marinId, issueId, interactionId, handoffId } = await fixture();
    const t0 = Date.now() - 60_000;
    const cardRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: cardContext(issueId, interactionId), createdAt: new Date(t0),
    });
    const legacyRunId = await seedQueuedRun({
      companyId, agentId: marinId, issueId, contextSnapshot: mentionContext(issueId, handoffId), createdAt: new Date(t0 + 1_000),
    });
    await heartbeat.resumeQueuedRuns();
    await started(cardRunId);
    let legacyStarted = true;
    try { await started(legacyRunId, 3_000); } catch { legacyStarted = false; }
    console.log("MER370-LEGACY-QUEUED-MENTION-STARTED", legacyStarted);
    expect(legacyStarted).toBe(true);
  }, 30_000);
});
