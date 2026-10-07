import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

// MER-309: a typed interaction addressed to an agent wakes that agent with
// `interaction_pending` (routes/issues.ts, interaction creation). The worker
// usually keeps the issue, so the queued-run claim refused the only agent
// allowed to answer as `issue_assignee_changed` before it started (live run
// 6fb23962, 7 h 17 m unserved). These tests drive the real heartbeat claim with
// the exact stored shapes of the two MER-290 runs.

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Interaction addressee admission test run.",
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
    `Skipping embedded Postgres interaction addressee admission tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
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

type Card = {
  status?: string;
  addresseeAgentId: string | null;
  addresseeUserId?: string | null;
  createdByAgentId: string;
  effectiveResolverPolicy?: string;
  issueId: string;
  companyId: string;
};

describeEmbeddedPostgres("typed interaction addressee admission (MER-309)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const executeCallsForRun = (runId: string) =>
    mockAdapterExecute.mock.calls.filter(([context]) => context?.runId === runId).length;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-interaction-addressee-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, {
      runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
    });
    await ensureIssueRelationsTable(db);
  }, 20_000);

  afterEach(async () => {
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    let idlePolls = 0;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
      if (!runs.some((run) => run.status === "queued" || run.status === "running")) {
        idlePolls += 1;
        if (idlePolls >= 3) break;
      } else {
        idlePolls = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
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
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    return agentId;
  }

  async function seedIssue(input: {
    companyId: string;
    assigneeAgentId: string;
    status?: string;
    executionState?: Record<string, unknown> | null;
  }) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: "Worker keeps the issue while a named reviewer answers a card",
      status: input.status ?? "in_review",
      priority: "medium",
      assigneeAgentId: input.assigneeAgentId,
      executionState: input.executionState ?? null,
    });
    return issueId;
  }

  // Mirrors the stored MER-290 re-review card 600c034b: request_confirmation,
  // `anyone` inherited, addressed to the reviewer, created by the worker.
  async function seedCard(card: Card) {
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId: card.companyId,
      issueId: card.issueId,
      kind: "request_confirmation",
      status: card.status ?? "pending",
      continuationPolicy: "wake_assignee",
      requestedResolverPolicy: card.effectiveResolverPolicy ?? "anyone",
      effectiveResolverPolicy: card.effectiveResolverPolicy ?? "anyone",
      resolverPolicyProvenance: "inherited",
      title: "Re-review the exact head",
      createdByAgentId: card.createdByAgentId,
      addresseeAgentId: card.addresseeAgentId,
      addresseeUserId: card.addresseeUserId ?? null,
      payload: {
        version: 1,
        prompt: "Re-review the exact head?",
        target: { type: "issue_document", key: "review", issueId: card.issueId, revisionId: randomUUID() },
      },
      resolvedAt: (card.status ?? "pending") === "pending" ? null : new Date(),
    });
    return interactionId;
  }

  // Exact context of live run 6fb23962 (issue.interaction.created).
  function pendingContext(issueId: string, interactionId: string) {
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

  // Exact context of live run 585890b8 (obsolete rejection continuation).
  function rejectionContinuationContext(issueId: string, interactionId: string) {
    return {
      source: "issue.interaction.reject",
      taskId: issueId,
      issueId,
      taskKey: issueId,
      wakeReason: "issue_commented",
      wakeSource: "automation",
      sourceRunId: null,
      interactionId,
      interactionKind: "request_confirmation",
      sourceCommentId: null,
      interactionStatus: "rejected",
      wakeTriggerDetail: "system",
    };
  }

  async function seedQueuedRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    contextSnapshot: Record<string, unknown>;
  }) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: input.companyId,
      agentId: input.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: String(input.contextSnapshot.wakeReason),
      payload: { issueId: input.issueId, interactionId: input.contextSnapshot.interactionId },
      status: "queued",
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
    });
    await db.update(agentWakeupRequests).set({ runId }).where(eq(agentWakeupRequests.id, wakeupRequestId));
    return runId;
  }

  async function settledRun(runId: string) {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const run = await db
        .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, startedAt: heartbeatRuns.startedAt })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      if (run && run.status !== "queued" && run.status !== "running") return run;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`run ${runId} did not settle`);
  }

  async function assigneeOf(issueId: string) {
    return db.select({ assigneeAgentId: issues.assigneeAgentId }).from(issues)
      .where(eq(issues.id, issueId)).then((rows) => rows[0]?.assigneeAgentId ?? null);
  }

  async function seedWorkerReviewerFixture(issueStatus = "in_review") {
    const companyId = await seedCompany();
    const workerId = await seedAgent(companyId, "Worker");
    const reviewerId = await seedAgent(companyId, "Reviewer");
    const issueId = await seedIssue({ companyId, assigneeAgentId: workerId, status: issueStatus });
    return { companyId, workerId, reviewerId, issueId };
  }

  it("starts the named reviewer from the route's own wake while the worker keeps the issue", async () => {
    const { companyId, workerId, reviewerId, issueId } = await seedWorkerReviewerFixture();
    const interactionId = await seedCard({ companyId, issueId, createdByAgentId: workerId, addresseeAgentId: reviewerId });

    // The exact wakeup call routes/issues.ts makes on interaction creation.
    const run = await heartbeat.wakeup(reviewerId, {
      source: "automation",
      triggerDetail: "system",
      reason: "interaction_pending",
      payload: {
        issueId,
        interactionId,
        interactionKind: "request_confirmation",
        sourceCommentId: null,
        sourceRunId: null,
        mutation: "interaction",
      },
      idempotencyKey: `interaction-pending:${interactionId}`,
      requestedByActorType: "agent",
      requestedByActorId: workerId,
      contextSnapshot: {
        issueId,
        taskId: issueId,
        interactionId,
        interactionKind: "request_confirmation",
        sourceCommentId: null,
        sourceRunId: null,
        wakeReason: "interaction_pending",
        source: "issue.interaction.created",
      },
    });
    expect(run).not.toBeNull();
    const settled = await settledRun(run!.id);
    expect(settled.errorCode).not.toBe("issue_assignee_changed");
    expect(settled.status).toBe("succeeded");
    expect(settled.startedAt).not.toBeNull();
    expect(executeCallsForRun(run!.id)).toBe(1);
    expect(await assigneeOf(issueId)).toBe(workerId);
  });

  it.each(["in_review", "in_progress"])(
    "admits the live 6fb23962 queued shape for a pending card on an %s issue",
    async (issueStatus) => {
      const { companyId, workerId, reviewerId, issueId } = await seedWorkerReviewerFixture(issueStatus);
      const interactionId = await seedCard({ companyId, issueId, createdByAgentId: workerId, addresseeAgentId: reviewerId });
      const runId = await seedQueuedRun({
        companyId, agentId: reviewerId, issueId, contextSnapshot: pendingContext(issueId, interactionId),
      });

      await heartbeat.resumeQueuedRuns();

      const settled = await settledRun(runId);
      expect(settled).toMatchObject({ status: "succeeded" });
      expect(executeCallsForRun(runId)).toBe(1);
      expect(await assigneeOf(issueId)).toBe(workerId);
    },
  );

  it("still cancels the obsolete 585890b8 rejection continuation after ownership moved back", async () => {
    const { companyId, workerId, reviewerId, issueId } = await seedWorkerReviewerFixture("in_progress");
    // The old card was addressed to and rejected by the reviewer, who owned the
    // issue then; ownership has since moved back to the worker.
    const interactionId = await seedCard({
      companyId, issueId, createdByAgentId: workerId, addresseeAgentId: reviewerId, status: "rejected",
    });
    const runId = await seedQueuedRun({
      companyId, agentId: reviewerId, issueId, contextSnapshot: rejectionContinuationContext(issueId, interactionId),
    });

    await heartbeat.resumeQueuedRuns();

    expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    expect(executeCallsForRun(runId)).toBe(0);
  });

  it("does not let a pending card turn a resolved-continuation context into an addressee wake", async () => {
    const { companyId, workerId, reviewerId, issueId } = await seedWorkerReviewerFixture("in_progress");
    const interactionId = await seedCard({ companyId, issueId, createdByAgentId: workerId, addresseeAgentId: reviewerId });
    const runId = await seedQueuedRun({
      companyId, agentId: reviewerId, issueId, contextSnapshot: rejectionContinuationContext(issueId, interactionId),
    });

    await heartbeat.resumeQueuedRuns();

    expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    expect(executeCallsForRun(runId)).toBe(0);
  });

  it.each([
    { label: "accepted", card: { status: "accepted" } },
    { label: "rejected", card: { status: "rejected" } },
    { label: "answered", card: { status: "answered" } },
    { label: "withdrawn (cancelled)", card: { status: "cancelled" } },
    { label: "expired", card: { status: "expired" } },
    { label: "addressed to another agent", card: { addressee: "bystander" } },
    { label: "addressed to a user only", card: { addressee: "none", addresseeUserId: "board-user" } },
    { label: "open to anyone with no addressee", card: { addressee: "none" } },
    { label: "human-only though addressed to the reviewer", card: { effectiveResolverPolicy: "human_only" } },
    { label: "on another issue of the same company", card: { otherIssue: true } },
    { label: "in another company", card: { otherCompany: true } },
  ] as const)("cancels the addressee wake when the card is $label", async ({ card }) => {
    const { companyId, workerId, reviewerId, issueId } = await seedWorkerReviewerFixture();
    const bystanderId = await seedAgent(companyId, "Bystander");
    let cardCompanyId = companyId;
    let cardIssueId = issueId;
    let cardCreator = workerId;
    if ("otherIssue" in card) {
      cardIssueId = await seedIssue({ companyId, assigneeAgentId: workerId });
    }
    if ("otherCompany" in card) {
      cardCompanyId = await seedCompany();
      cardCreator = await seedAgent(cardCompanyId, "ForeignWorker");
      cardIssueId = await seedIssue({ companyId: cardCompanyId, assigneeAgentId: cardCreator });
    }
    const addressee = "addressee" in card
      ? (card.addressee === "bystander" ? bystanderId : null)
      : reviewerId;
    const interactionId = await seedCard({
      companyId: cardCompanyId,
      issueId: cardIssueId,
      createdByAgentId: cardCreator,
      addresseeAgentId: addressee,
      addresseeUserId: "addresseeUserId" in card ? card.addresseeUserId : null,
      status: "status" in card ? card.status : "pending",
      effectiveResolverPolicy: "effectiveResolverPolicy" in card ? card.effectiveResolverPolicy : undefined,
    });
    const runId = await seedQueuedRun({
      companyId, agentId: reviewerId, issueId, contextSnapshot: pendingContext(issueId, interactionId),
    });

    await heartbeat.resumeQueuedRuns();

    expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    expect(executeCallsForRun(runId)).toBe(0);
  });

  it.each([
    { label: "a forged source", patch: { source: "issue.comment" } },
    { label: "a different wake reason", patch: { wakeReason: "issue_assigned" } },
    { label: "no interaction id", patch: { interactionId: null } },
    { label: "a non-uuid interaction id", patch: { interactionId: "not-a-uuid" } },
    { label: "a context issue that differs from the card's", patch: { mismatchedIssue: true } },
  ] as const)("cancels a stale or forged wake context with $label", async ({ patch }) => {
    const { companyId, workerId, reviewerId, issueId } = await seedWorkerReviewerFixture();
    const interactionId = await seedCard({ companyId, issueId, createdByAgentId: workerId, addresseeAgentId: reviewerId });
    const context: Record<string, unknown> = { ...pendingContext(issueId, interactionId) };
    if ("source" in patch) context.source = patch.source;
    if ("wakeReason" in patch) context.wakeReason = patch.wakeReason;
    if ("interactionId" in patch) context.interactionId = patch.interactionId;
    let runIssueId = issueId;
    if ("mismatchedIssue" in patch) {
      // The run targets another issue of the worker's while naming this card.
      runIssueId = await seedIssue({ companyId, assigneeAgentId: workerId });
      context.issueId = runIssueId;
      context.taskId = runIssueId;
      context.taskKey = runIssueId;
    }
    const runId = await seedQueuedRun({ companyId, agentId: reviewerId, issueId: runIssueId, contextSnapshot: context });

    await heartbeat.resumeQueuedRuns();

    expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    expect(executeCallsForRun(runId)).toBe(0);
  });

  it("refuses once the card is resolved after the wake was queued", async () => {
    const { companyId, workerId, reviewerId, issueId } = await seedWorkerReviewerFixture();
    const interactionId = await seedCard({ companyId, issueId, createdByAgentId: workerId, addresseeAgentId: reviewerId });
    const runId = await seedQueuedRun({
      companyId, agentId: reviewerId, issueId, contextSnapshot: pendingContext(issueId, interactionId),
    });
    await db.update(issueThreadInteractions)
      .set({ status: "cancelled", resolvedAt: new Date() })
      .where(eq(issueThreadInteractions.id, interactionId));

    await heartbeat.resumeQueuedRuns();

    expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    expect(executeCallsForRun(runId)).toBe(0);
  });

  it("follows the card, not the owner, when the issue changes owner while the card is pending", async () => {
    const { companyId, workerId, reviewerId, issueId } = await seedWorkerReviewerFixture();
    const newOwnerId = await seedAgent(companyId, "NewOwner");
    const interactionId = await seedCard({ companyId, issueId, createdByAgentId: workerId, addresseeAgentId: reviewerId });
    const runId = await seedQueuedRun({
      companyId, agentId: reviewerId, issueId, contextSnapshot: pendingContext(issueId, interactionId),
    });
    await db.update(issues).set({ assigneeAgentId: newOwnerId }).where(eq(issues.id, issueId));

    await heartbeat.resumeQueuedRuns();

    expect(await settledRun(runId)).toMatchObject({ status: "succeeded" });
    expect(executeCallsForRun(runId)).toBe(1);
    expect(await assigneeOf(issueId)).toBe(newOwnerId);
  });

  it.each(["done", "cancelled"])("does not run the addressee on a %s issue", async (status) => {
    const { companyId, workerId, reviewerId, issueId } = await seedWorkerReviewerFixture();
    const interactionId = await seedCard({ companyId, issueId, createdByAgentId: workerId, addresseeAgentId: reviewerId });
    const runId = await seedQueuedRun({
      companyId, agentId: reviewerId, issueId, contextSnapshot: pendingContext(issueId, interactionId),
    });
    await db.update(issues).set({ status }).where(eq(issues.id, issueId));

    await heartbeat.resumeQueuedRuns();

    expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_terminal_status" });
    expect(executeCallsForRun(runId)).toBe(0);
  });

  it("keeps a live review stage in control: a card to someone else does not bypass the stage participant", async () => {
    const companyId = await seedCompany();
    const workerId = await seedAgent(companyId, "Worker");
    const stageReviewerId = await seedAgent(companyId, "StageReviewer");
    const reviewerId = await seedAgent(companyId, "Reviewer");
    const stage = (participantAgentId: string) => ({
      status: "pending",
      currentStageId: randomUUID(),
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: participantAgentId, userId: null },
      returnAssignee: { type: "agent", agentId: workerId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    const issueId = await seedIssue({
      companyId, assigneeAgentId: stageReviewerId, status: "in_review", executionState: stage(stageReviewerId),
    });
    const interactionId = await seedCard({ companyId, issueId, createdByAgentId: stageReviewerId, addresseeAgentId: reviewerId });
    const refusedRunId = await seedQueuedRun({
      companyId, agentId: reviewerId, issueId, contextSnapshot: pendingContext(issueId, interactionId),
    });

    await heartbeat.resumeQueuedRuns();

    expect(await settledRun(refusedRunId)).toMatchObject({
      status: "cancelled", errorCode: "issue_review_participant_changed",
    });
    expect(executeCallsForRun(refusedRunId)).toBe(0);

    // Control: when the addressee is the stage's own participant, it runs.
    const ownIssueId = await seedIssue({
      companyId, assigneeAgentId: workerId, status: "in_review", executionState: stage(reviewerId),
    });
    const ownCardId = await seedCard({ companyId, issueId: ownIssueId, createdByAgentId: workerId, addresseeAgentId: reviewerId });
    const admittedRunId = await seedQueuedRun({
      companyId, agentId: reviewerId, issueId: ownIssueId, contextSnapshot: pendingContext(ownIssueId, ownCardId),
    });

    await heartbeat.resumeQueuedRuns();

    expect(await settledRun(admittedRunId)).toMatchObject({ status: "succeeded" });
    expect(executeCallsForRun(admittedRunId)).toBe(1);
  });
});
