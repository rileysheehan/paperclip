import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { heartbeatService } from "../services/heartbeat.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0, signal: null, timedOut: false, errorMessage: null,
    summary: "Conversation lane test run.", provider: "test", model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_CONVERSATION_LANE_TEST_DATABASE_URL");
const support = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

function wakeIds(context: unknown): string[] {
  const c = (context ?? {}) as Record<string, unknown>;
  return [c.wakeCommentId, ...(Array.isArray(c.wakeCommentIds) ? c.wakeCommentIds : [])].filter((v): v is string => typeof v === "string");
}

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

describeEmbeddedPostgres("MER-2063: a chat turn is not queued behind board work", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-conversation-lane-");
    db = createDb(external ?? tempDb!.connectionString);
    await db.insert(authUsers).values({ id: "riley", name: "Riley", email: "riley@example.test", createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(heartbeatRuns.status, "running"));
    await heartbeat.drainActiveRunExecutions();
    mockAdapterExecute.mockClear();
  });

  afterAll(async () => {
    await heartbeat.drainActiveRunExecutions();
    await tempDb?.cleanup();
  });

  async function fixture(heartbeatConfig: Record<string, unknown>) {
    const companyId = randomUUID(), agentId = randomUUID();
    const boardA = randomUUID(), boardB = randomUUID(), boardC = randomUUID(), chat = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Lane",
      issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "riley" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "riley", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Keely", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2, ...heartbeatConfig } } });
    await db.insert(issues).values([
      { id: boardA, companyId, title: "Board A", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "riley" },
      { id: boardB, companyId, title: "Board B", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "riley" },
      { id: boardC, companyId, title: "Board C", status: "todo", assigneeAgentId: agentId, responsibleUserId: "riley" },
      { id: chat, companyId, title: "Keely and Riley", status: "in_progress", assigneeAgentId: agentId,
        responsibleUserId: "riley", conversationAgentId: agentId, conversationUserId: "riley", conversationState: "active" },
    ]);
    // Both shared slots held by board work, as on 2026-11-13 21:11Z.
    await db.insert(heartbeatRuns).values([boardA, boardB].map((issueId) => ({
      companyId, agentId, status: "running" as const, invocationSource: "automation" as const,
      triggerDetail: "system" as const, contextSnapshot: { issueId }, startedAt: new Date(),
    })));
    const rileyComment = randomUUID(), agentComment = randomUUID();
    await db.insert(issueComments).values([
      { id: rileyComment, companyId, issueId: chat, authorUserId: "riley", body: "checking to see if this works?" },
      { id: agentComment, companyId, issueId: chat, authorAgentId: agentId, body: "Following up on my own." },
    ]);
    return { companyId, agentId, boardC, chat, rileyComment, agentComment };
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  function chatWake(f: Fixture, commentId?: string, source = "automation") {
    return heartbeat.wakeup(f.agentId, {
      source: source as "automation", triggerDetail: "system", reason: "issue_commented",
      payload: commentId ? { issueId: f.chat, commentId } : { issueId: f.chat },
      contextSnapshot: { issueId: f.chat, wakeReason: "issue_commented" },
      ...(commentId === f.rileyComment ? { requestedByActorType: "user" as const, requestedByActorId: "riley" } : {}),
    });
  }

  async function stillWaits(f: Fixture) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const run = await runFor(f.companyId, f.chat);
    if (run) expect(run.status).toBe("queued");
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }

  async function runFor(companyId: string, issueId: string) {
    const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    return rows.find((row) => (row.contextSnapshot as Record<string, unknown> | null)?.issueId === issueId);
  }

  it("starts Riley's chat turn at once while board work keeps waiting", async () => {
    const f = await fixture({ maxConcurrentConversationRuns: 1 });
    const turn = await chatWake(f, f.rileyComment);
    expect(turn).not.toBeNull();
    expect(wakeIds((await runFor(f.companyId, f.chat))?.contextSnapshot)).toContain(f.rileyComment);
    expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1, 10_000)).toBe(true);
    const board = await heartbeat.wakeup(f.agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.boardC }, contextSnapshot: { issueId: f.boardC, wakeReason: "issue_assigned" } });
    expect(board).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await runFor(f.companyId, f.boardC))?.status).toBe("queued");
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("an automation wake on the conversation, with no person's comment, does not take the lane (MER-2384)", async () => {
    const f = await fixture({ maxConcurrentConversationRuns: 1 });
    await chatWake(f);
    await stillWaits(f);
  }, 30_000);

  it("a wake from the agent's own comment on the conversation does not take the lane (MER-2384)", async () => {
    const f = await fixture({ maxConcurrentConversationRuns: 1 });
    await chatWake(f, f.agentComment);
    await stillWaits(f);
  }, 30_000);

  it("after the shared limit drops below the running board work, Riley's turn waits for it to drain (MER-2384)", async () => {
    const f = await fixture({ maxConcurrentConversationRuns: 1, maxConcurrentRuns: 1 });
    await chatWake(f, f.rileyComment);
    await stillWaits(f);
  }, 30_000);

  it("without the opt-in setting the old single pool holds: Riley's turn waits", async () => {
    const f = await fixture({});
    await chatWake(f, f.rileyComment);
    await stillWaits(f);
  }, 30_000);
});
