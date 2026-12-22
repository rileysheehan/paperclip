import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { AgentRunSlotsFull, assertAgentRunSlotFree } from "../services/heartbeat/run-slot-admission.js";

// MER-2653: 2026.1120.0-beta.0 checks the run limit again inside every claim (assertAgentRunSlotFree). The MER-2063
// conversation lane must hold there too, with the same arithmetic as the dispatcher's allocateRunLanes: a person's
// turn may run up to maxConcurrentRuns + maxConcurrentConversationRuns; any other run sees the shared pool less the
// person's turns in the lane. Without the opt-in setting the claim check is upstream's single pool.

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RUN_SLOT_LANE_TEST_DATABASE_URL");
const support = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("MER-2653: the claim-time run limit keeps the conversation lane", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-slot-lane-");
    db = createDb(external ?? tempDb!.connectionString);
    await db.insert(authUsers).values({ id: "riley", name: "Riley", email: "riley@example.test", createdAt: new Date(), updatedAt: new Date() });
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function fixture(heartbeat: Record<string, unknown>, running: { board: number; lane: number }) {
    const companyId = randomUUID(), agentId = randomUUID(), board = randomUUID(), chat = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Lane",
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "riley" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "riley", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Keely", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, ...heartbeat } } });
    await db.insert(issues).values([
      { id: board, companyId, title: "Board", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "riley" },
      { id: chat, companyId, title: "Keely and Riley", status: "in_progress", assigneeAgentId: agentId,
        responsibleUserId: "riley", conversationAgentId: agentId, conversationUserId: "riley", conversationState: "active" },
    ]);
    const rileyComment = randomUUID(), agentComment = randomUUID();
    await db.insert(issueComments).values([
      { id: rileyComment, companyId, issueId: chat, authorUserId: "riley", body: "are you there?" },
      { id: agentComment, companyId, issueId: chat, authorAgentId: agentId, body: "Following up on my own." },
    ]);
    const rows = [
      ...Array.from({ length: running.board }, () => ({ issueId: board })),
      ...Array.from({ length: running.lane }, () => ({ issueId: chat, wakeCommentId: rileyComment })),
    ];
    if (rows.length) await db.insert(heartbeatRuns).values(rows.map((contextSnapshot) => ({
      companyId, agentId, status: "running" as const, invocationSource: "automation" as const,
      triggerDetail: "system" as const, contextSnapshot, startedAt: new Date(),
    })));
    const claiming = (contextSnapshot: Record<string, unknown>) => ({
      id: randomUUID(), companyId, agentId, retryOfRunId: null, contextSnapshot,
    });
    return {
      laneRun: claiming({ issueId: chat, wakeCommentId: rileyComment }),
      agentCommentRun: claiming({ issueId: chat, wakeCommentId: agentComment }),
      boardRun: claiming({ issueId: board }),
    };
  }

  it("lets Riley's turn claim the lane slot while board work holds both shared slots", async () => {
    const f = await fixture({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 1 }, { board: 2, lane: 0 });
    await expect(assertAgentRunSlotFree(db, f.laneRun)).resolves.toBeUndefined();
    await expect(assertAgentRunSlotFree(db, f.boardRun)).rejects.toBeInstanceOf(AgentRunSlotsFull);
  });

  it("an agent's own comment on the conversation does not take the lane", async () => {
    const f = await fixture({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 1 }, { board: 2, lane: 0 });
    await expect(assertAgentRunSlotFree(db, f.agentCommentRun)).rejects.toBeInstanceOf(AgentRunSlotsFull);
  });

  it("a running chat turn in the lane does not use up a shared slot", async () => {
    const f = await fixture({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 1 }, { board: 1, lane: 1 });
    await expect(assertAgentRunSlotFree(db, f.boardRun)).resolves.toBeUndefined();
  });

  it("nothing runs above the combined ceiling", async () => {
    const f = await fixture({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 1 }, { board: 2, lane: 1 });
    await expect(assertAgentRunSlotFree(db, f.laneRun)).rejects.toBeInstanceOf(AgentRunSlotsFull);
    await expect(assertAgentRunSlotFree(db, f.boardRun)).rejects.toBeInstanceOf(AgentRunSlotsFull);
  });

  it("a second chat turn beyond the lane falls back to the shared pool", async () => {
    const full = await fixture({ maxConcurrentRuns: 1, maxConcurrentConversationRuns: 1 }, { board: 1, lane: 1 });
    await expect(assertAgentRunSlotFree(db, full.laneRun)).rejects.toBeInstanceOf(AgentRunSlotsFull);
    const free = await fixture({ maxConcurrentRuns: 1, maxConcurrentConversationRuns: 1 }, { board: 0, lane: 1 });
    await expect(assertAgentRunSlotFree(db, free.laneRun)).resolves.toBeUndefined();
  });

  it("without the opt-in setting the claim keeps upstream's single pool", async () => {
    const f = await fixture({ maxConcurrentRuns: 2 }, { board: 2, lane: 0 });
    await expect(assertAgentRunSlotFree(db, f.laneRun)).rejects.toBeInstanceOf(AgentRunSlotsFull);
    const zero = await fixture({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 0 }, { board: 1, lane: 1 });
    await expect(assertAgentRunSlotFree(db, zero.boardRun)).rejects.toBeInstanceOf(AgentRunSlotsFull);
  });
});
