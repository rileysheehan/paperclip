import { and, asc, eq, like, sql } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { agents, agentWakeupRequests, chatActions, chatEndpointLeases, chatEndpoints, chatExternalPrincipals, companies, heartbeatRuns, issues } from "@paperclipai/db";
import { extractWakeCommentIds, heartbeatService } from "../../services/heartbeat.js";
import { stopActiveConversationWork } from "../../services/chat-channels/inbound/stop.js";
import { issueService } from "../../services/issues.js";
import { createChatChannelHarness } from "./harness.js";
import { type TestDb, describeEmbeddedPostgres, makeMessage, makeThread } from "./providers.js";

type Turn = { runId: string; agent: { id: string }; context: Record<string, unknown> };
const execute = vi.hoisted(() => vi.fn());
vi.mock("../../adapters/index.js", async () => {
  const actual = await vi.importActual<typeof import("../../adapters/index.js")>("../../adapters/index.js");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute })) };
});

describeEmbeddedPostgres("messages waiting in one Agent Chat conversation", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });

  async function conversation(options: { deferWebhookProcessing?: boolean } = {}) {
    const fixture = await h.seedCompany();
    const { companyId, assignedAgentId: agentId } = fixture;
    const heartbeat = heartbeatService(db);
    const turns: string[][] = [];
    const gates: Array<Promise<void>> = [], releases: Array<() => void> = [];
    execute.mockReset().mockImplementation(async (turn: Turn) => {
      const ids = extractWakeCommentIds(turn.context);
      turns.push(ids);
      await gates[turns.length - 1];
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, turn.runId));
      await issueService(db).addComment(String(run!.contextSnapshot!.issueId), `Answer ${turns.length}`, { agentId: turn.agent.id, runId: turn.runId });
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Answered.", provider: "test", model: "test" };
    });
    const telegram = await h.configuredTelegramEndpoint(fixture, options);
    const { endpoint, service, callbacks } = telegram;
    const chatId = String(70_000_000 + Math.floor(Math.random() * 1e6));
    const { thread } = makeThread({ channelId: chatId, id: `telegram:${chatId}`, isDM: true, name: "Riley" });
    let messageId = 100;
    const send = (text: string, sentAt = Date.now()) => {
      messageId += 1;
      return h.deliverMessage({ callbacks, endpointId: endpoint.id, provider: "telegram", thread, trigger: "direct_message",
        message: makeMessage({ id: `${chatId}:${messageId}`, text, userId: chatId,
          raw: { message_id: messageId, date: Math.floor(sentAt / 1_000), chat: { id: Number(chatId), type: "private" } } }) });
    };
    // With deferred webhooks a message is taken in after its request returned. The intake that took it keeps its lease a
    // little longer, and would take in the next message at once, under the settings it started with.
    const accepted = async () => {
      await vi.waitFor(async () => {
        expect((await h.readChatDeliveriesByEndpointId(endpoint.id)).map((row) => row.state))
          .toEqual(Array.from({ length: messageId - 100 }, () => "processed"));
        expect(await db.select({ id: chatEndpointLeases.id }).from(chatEndpointLeases)
          .where(and(eq(chatEndpointLeases.endpointId, endpoint.id), like(chatEndpointLeases.leaseKey, "inbound:%")))).toEqual([]);
      }, { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 250));
    };
    await send("hello");
    await accepted();
    const [principal] = await db.select().from(chatExternalPrincipals).where(eq(chatExternalPrincipals.externalId, chatId));
    const intent = await service.createLinkIntent(endpoint.id, principal!.id, 1_800);
    await service.confirmIdentityLink(new URL(intent.confirmationUrl).searchParams.get("token")!, "owner-user");
    await db.update(chatEndpoints).set({ status: "active", executionDefaults: { conversationTarget: "agent_chat" } }).where(eq(chatEndpoints.id, endpoint.id));
    await send("open the chat");
    await accepted();
    const [chat] = await db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.conversationAgentId, agentId)));
    const issueId = chat!.id;
    const bound = (await h.readChatConversationsByEndpointId(endpoint.id)).find((row) => row.issueId === issueId);
    await db.update(companies).set({ defaultResponsibleUserId: "owner-user" }).where(eq(companies.id, companyId));
    await db.update(agents).set({ adapterType: "codex_local", status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } })
      .where(eq(agents.id, agentId));
    await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: new Date() }).where(eq(agentWakeupRequests.companyId, companyId));
    telegram.wakeup.mockImplementation(heartbeat.wakeup);
    onTestFinished(async () => { releases.forEach((release) => release()); await heartbeat.drainActiveRunExecutions(); });
    const idOf = async (text: string) => (await h.readIssueCommentsByIssueId(issueId)).find((row) => row.body.includes(text))?.id;
    const waiting = () => db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"))).orderBy(asc(agentWakeupRequests.requestedAt));
    const idsOf = (wake: { payload: unknown }) =>
      extractWakeCommentIds((wake.payload as { _paperclipWakeContext: Record<string, unknown> })._paperclipWakeContext);
    const busy = () => { let release!: () => void; gates.push(new Promise((resolve) => { release = resolve; })); releases.push(release); return release; };
    const settled = async (count: number) => {
      await vi.waitFor(async () => {
        const runs = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`));
        expect(runs.map((run) => [run.status, run.error])).toEqual(Array.from({ length: count }, () => ["succeeded", null]));
      }, { timeout: 15_000, interval: 100 });
    };
    return { ...telegram, companyId, agentId, issueId, conversationId: bound!.id, principalId: principal!.id, heartbeat, turns, send, idOf, waiting,
      idsOf, busy, settled };
  }

  it("answers everything sent while the agent was busy in one turn, with one queued notice", async () => {
    const t = await conversation();
    const release = t.busy();
    await t.send("first question");
    await vi.waitFor(() => expect(t.turns).toHaveLength(1), { timeout: 10_000 });
    for (const text of ["what is the gap", "*gap analysis", "and who owns it"]) {
      await t.send(text);
      await t.service.processPendingPublications();
    }
    const batch = await Promise.all(["what is the gap", "*gap analysis", "and who owns it"].map(t.idOf));
    expect((await t.waiting()).map(t.idsOf)).toEqual([batch]);
    const notices = (await h.readChatPublicationsByEndpointId(t.endpoint.id)).filter((row) => row.idempotencyKey.includes(":queued:"));
    expect(notices).toHaveLength(1);

    release();
    await t.settled(2);
    expect(t.turns).toEqual([[await t.idOf("first question")], batch]);
    // Every message keeps its own receipt, and it closes with the turn that answered it.
    await vi.waitFor(async () => {
      const receipts = await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests)
        .innerJoin(chatActions, eq(chatActions.id, agentWakeupRequests.id))
        .where(and(eq(agentWakeupRequests.companyId, t.companyId), sql`${chatActions.payload}->>'commentId' = any(${sql.param(batch)}::text[])`));
      expect(receipts).toHaveLength(3);
      expect(receipts.filter((row) => !["completed", "coalesced"].includes(row.status))).toEqual([]);
    }, { timeout: 5_000 });
  }, 60_000);

  it("keeps /new at its place: messages before and after it stay apart", async () => {
    const t = await conversation();
    const release = t.busy();
    await t.send("first question");
    await vi.waitFor(() => expect(t.turns).toHaveLength(1), { timeout: 10_000 });
    for (const text of ["old one", "old two", "/new", "fresh one", "fresh two"]) await t.send(text);
    const [oldOne, oldTwo, reset, freshOne, freshTwo] = await Promise.all(["old one", "old two", "/new", "fresh one", "fresh two"].map(t.idOf));
    expect((await t.waiting()).map(t.idsOf)).toEqual([[oldOne, oldTwo], [reset], [freshOne, freshTwo]]);
    release();
    await vi.waitFor(() => expect(t.turns.slice(1)).toEqual([[oldOne, oldTwo], [freshOne, freshTwo]]), { timeout: 15_000 });
    const [issue] = await h.readIssuesById(t.issueId);
    expect(issue!.conversationSessionGeneration).toBe(1);
  }, 60_000);

  it("a delayed /stop takes back only the messages sent before it", async () => {
    const t = await conversation();
    const release = t.busy();
    await t.send("first question");
    await vi.waitFor(() => expect(t.turns).toHaveLength(1), { timeout: 10_000 });
    await t.send("stop this one");
    await t.send("keep this one");
    const [stopped, kept] = await Promise.all(["stop this one", "keep this one"].map(t.idOf));
    const [endpoint] = await h.readChatEndpointsById(t.endpoint.id);
    const stop = (onlySourceCommentIds: string[]) => stopActiveConversationWork(db, { endpoint: endpoint!, conversationId: t.conversationId,
      issueId: t.issueId, principalId: t.principalId, onlySourceCommentIds,
      lockCurrentPrincipalAuthorization: async () => ({ allowed: true, userId: "owner-user" }) });
    expect(await stop([stopped!])).toMatchObject({ authorized: true, cancelledWakeups: 1 });
    expect((await t.waiting()).map(t.idsOf)).toEqual([[kept]]);
    expect(await stop([stopped!, kept!])).toMatchObject({ cancelledWakeups: 1 });
    expect(await t.waiting()).toEqual([]);
    release();
    await t.settled(1);
  }, 60_000);

  it("a batch saved across a restart comes back whole", async () => {
    const t = await conversation();
    const release = t.busy();
    await t.send("first question");
    await vi.waitFor(() => expect(t.turns).toHaveLength(1), { timeout: 10_000 });
    await t.send("saved one");
    await t.send("saved two");
    const batch = await Promise.all(["saved one", "saved two"].map(t.idOf));
    const [saved] = await t.waiting();
    await db.update(agentWakeupRequests).set({ status: "cancelled" }).where(eq(agentWakeupRequests.id, saved!.id));
    release();
    await t.settled(1);
    // The server stopped before the finished turn could start the saved batch.
    await db.update(agentWakeupRequests).set({ status: "deferred_issue_execution", finishedAt: null, error: null,
      updatedAt: new Date(Date.now() - 60_000) }).where(eq(agentWakeupRequests.id, saved!.id));
    await t.heartbeat.resumeDeferredExecutionReceipts({ companyId: t.companyId });
    await t.settled(2);
    expect(t.turns[1]).toEqual(batch);
  }, 60_000);

  it("answers messages Telegram held during an outage in one turn", async () => {
    const t = await conversation({ deferWebhookProcessing: true });
    const texts = ["held one", "held two", "held three"];
    for (const [index, text] of texts.entries()) {
      await t.send(text, Date.now() - 3_600_000 + index * 600_000);
      // Telegram sends the next one only after this one was accepted.
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
    await vi.waitFor(() => expect(t.turns).toHaveLength(1), { timeout: 20_000 });
    await t.settled(1);
    expect(t.turns).toEqual([await Promise.all(texts.map(t.idOf))]);
    const notices = (await h.readChatPublicationsByEndpointId(t.endpoint.id)).filter((row) => row.idempotencyKey.includes(":queued:"));
    expect(notices).toEqual([]);
  }, 60_000);
});
