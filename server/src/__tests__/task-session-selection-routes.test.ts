import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys,
  agents,
  agentTaskSessions,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  issueThreadInteractions,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { logger } from "../middleware/logger.js";
import { actorMiddleware } from "../middleware/auth.js";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { requestConfirmationCustomTargetSchema } from "@paperclipai/shared";
import { agentRoutes } from "../routes/agents.js";
import { accessService } from "../services/index.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import {
  summarizeTaskSessionSelection,
  TASK_SESSION_SELECTION_AUTHORITY_TTL_MS,
  taskSessionSelectionTargetKey,
} from "../services/task-session-selection.js";

// MER-2199: an agent may read ONE agent's current session selection for ONE task,
// metadata only, once per human-only accepted card bound to that exact target on the
// issue its live signed run is working. The full listing and every mutation stay
// board-only. Every fixture here is disposable (its own embedded Postgres).

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping MER-2199 task-session selection tests: ${support.reason ?? "unsupported environment"}`);
}

type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

const SECRET_PARAM = "SECRET-PARAM-must-not-leak";
const SECRET_ERROR = "SECRET-ERROR-must-not-leak";
const SECRET_PROMPT = "SECRET-PROMPT-must-not-leak";
const SESSION_ID = "local-d735e59f0a48f99c";

function appFor(db: Db, actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", agentRoutes(db));
  app.use(errorHandler);
  return app;
}

describe("the authority target key fits the card schema", () => {
  it("is a valid request_confirmation custom target key", () => {
    const key = taskSessionSelectionTargetKey(randomUUID(), randomUUID());
    expect(requestConfirmationCustomTargetSchema.parse({ type: "custom", key }).key).toBe(key);
  });
});

describe("summarizeTaskSessionSelection (pure)", () => {
  const agentId = randomUUID();
  const taskKey = randomUUID();
  const runId = randomUUID();
  it("reports no row as not_selected and two rows as ambiguous", () => {
    expect(summarizeTaskSessionSelection(agentId, taskKey, [])).toMatchObject({ status: "not_selected", selection: null });
    const row = { taskKey, sessionParamsJson: { sessionId: SESSION_ID }, lastRunId: runId };
    expect(summarizeTaskSessionSelection(agentId, taskKey, [row, row]))
      .toEqual({ view: "selection", agentId, taskKey, status: "ambiguous", selection: null, reason: "multiple_rows" });
  });
  it.each([
    ["no params", null],
    ["array params", [SESSION_ID]],
    ["numeric session id", { sessionId: 42 }],
    ["empty session id", { sessionId: "" }],
    ["session id with a newline", { sessionId: `abc\n${SECRET_PARAM}` }],
    ["oversized session id", { sessionId: "a".repeat(201) }],
  ])("reports %s as unknown and discloses nothing", (_label, params) => {
    const out = summarizeTaskSessionSelection(agentId, taskKey, [{ taskKey, sessionParamsJson: params, lastRunId: runId }]);
    expect(out).toEqual({ view: "selection", agentId, taskKey, status: "unknown", selection: null, reason: "malformed_row" });
    expect(JSON.stringify(out)).not.toContain(SECRET_PARAM);
  });
  it("reports a malformed lastRunId or a mismatched taskKey as unknown", () => {
    expect(summarizeTaskSessionSelection(agentId, taskKey, [{ taskKey, sessionParamsJson: { sessionId: SESSION_ID }, lastRunId: "nope" }]).status).toBe("unknown");
    expect(summarizeTaskSessionSelection(agentId, taskKey, [{ taskKey: randomUUID(), sessionParamsJson: { sessionId: SESSION_ID }, lastRunId: runId }]).status).toBe("unknown");
  });
  it("discloses only taskKey, sessionId and lastRunId for a single well-formed row", () => {
    const out = summarizeTaskSessionSelection(agentId, taskKey, [{
      taskKey, sessionParamsJson: { sessionId: SESSION_ID, cwd: SECRET_PARAM, env: { TOKEN: SECRET_PARAM } }, lastRunId: runId,
    }]);
    expect(out).toEqual({ view: "selection", agentId, taskKey, status: "selected", selection: { taskKey, sessionId: SESSION_ID, lastRunId: runId } });
  });
});

describeEmbeddedPostgres("GET /agents/:id/task-sessions?view=selection (MER-2199)", () => {
  let db: Db;
  let stop: (() => Promise<void>) | undefined;
  let f: Awaited<ReturnType<typeof seed>>;

  beforeAll(async () => {
    const database = await startEmbeddedPostgresTestDatabase("task-session-selection-");
    db = createDb(database.connectionString);
    stop = () => database.cleanup();
  }, 120_000);

  afterAll(async () => {
    await stop?.();
  });

  async function seed() {
    const nonce = randomUUID().slice(0, 4).toUpperCase();
    const companyId = randomUUID();
    const foreignCompanyId = randomUUID();
    const boardUserId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: `Selection ${nonce}`, issuePrefix: `S${nonce}` },
      { id: foreignCompanyId, name: `Foreign ${nonce}`, issuePrefix: `F${nonce}` },
    ]);
    await db.insert(authUsers).values({ id: boardUserId, name: "Board", email: `${boardUserId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    const ids = { caller: randomUUID(), target: randomUUID(), other: randomUUID(), foreign: randomUUID() };
    await db.insert(agents).values([
      { id: ids.caller, companyId, name: "Caller", adapterType: "hermes_local" },
      { id: ids.target, companyId, name: "Targetina", adapterType: "hermes_local" },
      { id: ids.other, companyId, name: "Otherwise", adapterType: "hermes_local" },
      { id: ids.foreign, companyId: foreignCompanyId, name: "Foreigner", adapterType: "hermes_local" },
    ]);
    const [privateProject] = await db.insert(projects)
      .values({ companyId, name: `Private ${nonce}`, status: "in_progress", visibility: "private" }).returning();
    const issue = async (identifier: string, extra: Record<string, unknown> = {}, company = companyId) => {
      const [row] = await db.insert(issues).values({
        companyId: company, title: identifier, identifier, status: "in_progress", ...extra,
      }).returning();
      return row!;
    };
    const finding = await issue(`S${nonce}-1`);
    const task = await issue(`S${nonce}-2`, { assigneeAgentId: ids.target });
    const noSessionTask = await issue(`S${nonce}-3`);
    const privateTask = await issue(`S${nonce}-4`, { projectId: privateProject!.id });
    const ambiguousTask = await issue(`S${nonce}-5`);
    const malformedTask = await issue(`S${nonce}-6`);
    const otherIssue = await issue(`S${nonce}-7`);
    const foreignTask = await issue(`F${nonce}-1`, {}, foreignCompanyId);

    const run = async (agentId: string, status: string, issueId: string | null, company = companyId) => {
      const [row] = await db.insert(heartbeatRuns).values({
        companyId: company, agentId, status, contextSnapshot: issueId ? { issueId } : {},
      }).returning();
      return row!;
    };
    const cardRun = await run(ids.caller, "succeeded", finding.id);
    const liveRun = await run(ids.caller, "running", finding.id);
    const finishedRun = await run(ids.caller, "succeeded", finding.id);
    const liveRunOtherIssue = await run(ids.caller, "running", otherIssue.id);
    const liveRunNoIssue = await run(ids.caller, "running", null);
    const otherAgentLiveRun = await run(ids.other, "running", finding.id);
    const targetRun = await run(ids.target, "succeeded", task.id);

    await db.insert(agentTaskSessions).values([
      {
        companyId, agentId: ids.target, adapterType: "hermes_local", taskKey: task.id,
        sessionParamsJson: { sessionId: SESSION_ID, cwd: SECRET_PARAM, prompt: SECRET_PROMPT },
        sessionDisplayId: SESSION_ID, lastRunId: targetRun.id, lastError: SECRET_ERROR,
      },
      // Another adapter's row for the same task is not the current selection.
      {
        companyId, agentId: ids.target, adapterType: "claude_local", taskKey: noSessionTask.id,
        sessionParamsJson: { sessionId: "other-adapter", cwd: SECRET_PARAM }, lastRunId: targetRun.id,
      },
      {
        companyId, agentId: ids.target, adapterType: "hermes_local", taskKey: privateTask.id,
        sessionParamsJson: { sessionId: "private-session" }, lastRunId: targetRun.id,
      },
      {
        companyId, agentId: ids.target, adapterType: "hermes_local", taskKey: malformedTask.id,
        sessionParamsJson: { sessionId: { nested: SECRET_PARAM } }, lastRunId: targetRun.id, lastError: SECRET_ERROR,
      },
    ]);

    return {
      companyId, foreignCompanyId, boardUserId, ids, finding, task, noSessionTask, privateTask, ambiguousTask,
      malformedTask, otherIssue, foreignTask, cardRun, liveRun, finishedRun, liveRunOtherIssue, liveRunNoIssue,
      otherAgentLiveRun, targetRun,
    };
  }

  type CardInput = Partial<typeof issueThreadInteractions.$inferInsert> & {
    targetAgentId?: string;
    taskKey?: string;
    prompt?: string;
    resultExtra?: Record<string, unknown>;
  };

  async function card(input: CardInput = {}) {
    const targetAgentId = input.targetAgentId ?? f.ids.target;
    const taskKey = input.taskKey ?? f.task.id;
    const identifier = [f.task, f.noSessionTask, f.privateTask, f.ambiguousTask, f.malformedTask, f.otherIssue, f.foreignTask]
      .find((row) => row.id === taskKey)?.identifier ?? "UNKNOWN";
    const resolvedAt = input.resolvedAt ?? new Date(Date.now() - 60_000);
    const { targetAgentId: _t, taskKey: _k, prompt, resultExtra, ...columns } = input;
    const [row] = await db.insert(issueThreadInteractions).values({
      companyId: f.companyId,
      issueId: f.finding.id,
      kind: "request_confirmation",
      status: "accepted",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      createdByAgentId: f.ids.caller,
      sourceRunId: f.cardRun.id,
      resolvedByUserId: f.boardUserId,
      resolvedAt,
      payload: {
        version: 1,
        prompt: prompt ?? `Let Caller read Targetina's current session selection for ${identifier}, once.`,
        target: { type: "custom", key: taskSessionSelectionTargetKey(targetAgentId, taskKey) },
      },
      result: { version: 1, outcome: "accepted", ...(resultExtra ?? {}) },
      ...columns,
    }).returning();
    return row!;
  }

  function caller(overrides: Partial<NonNullable<Actor>> = {}): Actor {
    return {
      type: "agent",
      agentId: f.ids.caller,
      companyId: f.companyId,
      runId: f.liveRun.id,
      source: "agent_jwt",
      keyScope: { kind: "standard" },
      ...overrides,
    } as Actor;
  }

  const board: () => Actor = () => ({
    type: "board", userId: f.boardUserId, source: "local_implicit", isInstanceAdmin: true, companyIds: [f.companyId],
  } as Actor);

  function selectionUrl(taskKey = f.task.id, agentId = f.ids.target, extra = "") {
    return `/api/agents/${agentId}/task-sessions?view=selection&taskKey=${taskKey}${extra}`;
  }

  async function consumed(id: string) {
    const [row] = await db.select({ result: issueThreadInteractions.result }).from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, id));
    return (row!.result as Record<string, unknown> | null)?.consumedByRunId ?? null;
  }

  const AUTHORITY = "authority_missing_expired_or_consumed";
  const warn = vi.spyOn(logger, "warn");
  function refusalStages() {
    return warn.mock.calls
      .filter((call) => call[1] === "task-session selection read refused")
      .map((call) => (call[0] as { stage?: string }).stage);
  }

  function expectRefusal(res: request.Response, stage?: string) {
    if (stage) expect(refusalStages().at(-1)).toBe(stage);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: "Task-session selection read refused",
      code: "task_session_selection_refused",
      details: { code: "task_session_selection_refused" },
    });
    const text = JSON.stringify(res.body);
    for (const secret of [SESSION_ID, SECRET_PARAM, SECRET_ERROR, SECRET_PROMPT, f.targetRun.id]) {
      expect(text).not.toContain(secret);
    }
  }

  beforeEach(async () => {
    warn.mockClear();
    f = await seed();
  });

  it("serves the exact tuple once: allowlisted metadata only, authority consumed", async () => {
    const authority = await card();
    const app = appFor(db, caller());
    const res = await request(app).get(selectionUrl());
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({
      view: "selection", agentId: f.ids.target, taskKey: f.task.id, status: "selected",
      selection: { taskKey: f.task.id, sessionId: SESSION_ID, lastRunId: f.targetRun.id },
    });
    const text = JSON.stringify(res.body);
    for (const secret of [SECRET_PARAM, SECRET_ERROR, SECRET_PROMPT]) expect(text).not.toContain(secret);
    expect(await consumed(authority.id)).toBe(f.liveRun.id);
    // Single use: the same caller, run and card are refused the second time.
    expectRefusal(await request(app).get(selectionUrl()), AUTHORITY);
  });

  it("spends one card once even under concurrent reads", async () => {
    const authority = await card();
    const app = appFor(db, caller());
    const results = await Promise.all(Array.from({ length: 6 }, () => request(app).get(selectionUrl())));
    expect(results.filter((res) => res.status === 200)).toHaveLength(1);
    for (const res of results.filter((r) => r.status !== 200)) expectRefusal(res);
    expect(await consumed(authority.id)).toBe(f.liveRun.id);
  });

  it("refuses both reads when the card is spent between their check and their consume", async () => {
    const authority = await card();
    const app = appFor(db, caller());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select id from issue_thread_interactions where id = ${authority.id} for update`);
      await gate;
      await tx.update(issueThreadInteractions)
        .set({ result: { version: 1, outcome: "accepted", consumedByRunId: f.cardRun.id, consumedAt: new Date().toISOString() } })
        .where(eq(issueThreadInteractions.id, authority.id));
    });
    const pending = [request(app).get(selectionUrl()), request(app).get(selectionUrl())].map((r) => r.then((x) => x));
    let blocked = 0;
    for (let i = 0; i < 200 && blocked < 2; i += 1) {
      const rows = await db.execute(sql`select count(*)::int as n from pg_stat_activity
        where wait_event_type = 'Lock' and datname = current_database()`) as unknown as Array<{ n: number }>;
      blocked = rows[0]!.n;
      if (blocked < 2) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    release();
    await holder;
    expect(blocked).toBe(2); // both reads passed the check and waited on the consume
    for (const res of await Promise.all(pending)) expectRefusal(res);
    expect(refusalStages()).toEqual(["authority_lost_at_spend", "authority_lost_at_spend"]);
    expect(await consumed(authority.id)).toBe(f.cardRun.id);
  });

  it("reports a real no-selection (another adapter's row is not the selection)", async () => {
    await card({ taskKey: f.noSessionTask.id });
    const res = await request(appFor(db, caller())).get(selectionUrl(f.noSessionTask.id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ view: "selection", agentId: f.ids.target, taskKey: f.noSessionTask.id, status: "not_selected", selection: null });
    expect(JSON.stringify(res.body)).not.toContain("other-adapter");
  });

  it("reports a malformed stored selection as unknown without leaking it", async () => {
    await card({ taskKey: f.malformedTask.id });
    const res = await request(appFor(db, caller())).get(selectionUrl(f.malformedTask.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "unknown", selection: null, reason: "malformed_row" });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(SECRET_PARAM);
    expect(text).not.toContain(SECRET_ERROR);
  });

  it("reports duplicate rows as ambiguous, never a fabricated single selection", async () => {
    // Only a damaged store could hold two rows: drop the unique index in this disposable DB.
    await db.execute(sql`drop index if exists agent_task_sessions_company_agent_adapter_task_uniq`);
    try {
      await db.insert(agentTaskSessions).values([1, 2].map((n) => ({
        companyId: f.companyId, agentId: f.ids.target, adapterType: "hermes_local", taskKey: f.ambiguousTask.id,
        sessionParamsJson: { sessionId: `dup-${n}` }, lastRunId: f.targetRun.id,
      })));
      await card({ taskKey: f.ambiguousTask.id });
      const res = await request(appFor(db, caller())).get(selectionUrl(f.ambiguousTask.id));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: "ambiguous", selection: null, reason: "multiple_rows" });
      expect(JSON.stringify(res.body)).not.toContain("dup-");
    } finally {
      await db.delete(agentTaskSessions).where(eq(agentTaskSessions.taskKey, f.ambiguousTask.id));
      await db.execute(sql`create unique index if not exists agent_task_sessions_company_agent_adapter_task_uniq
        on agent_task_sessions (company_id, agent_id, adapter_type, task_key)`);
    }
  });

  describe("absent, expired or mismatched authority is refused, and the card stays unspent", () => {
    const cases: Array<[string, () => CardInput]> = [
      ["a pending card", () => ({ status: "pending", resolvedAt: null, resolvedByUserId: null, result: null })],
      ["a rejected card", () => ({ status: "rejected", resultExtra: { outcome: "rejected" } })],
      ["a cancelled card whose result still reads accepted", () => ({ status: "cancelled" })],
      ["a card of another kind", () => ({ kind: "request_checkbox_confirmation" })],
      ["a card open to anyone", () => ({ effectiveResolverPolicy: "anyone", requestedResolverPolicy: "anyone" })],
      ["a not-creator card", () => ({ effectiveResolverPolicy: "not_creator", requestedResolverPolicy: "not_creator" })],
      ["a card resolved by an agent", () => ({ resolvedByUserId: null, resolvedByAgentId: f.ids.other })],
      ["a card with no resolving user", () => ({ resolvedByUserId: null })],
      ["a card resolved by a user and an agent", () => ({ resolvedByAgentId: f.ids.other })],
      ["an accepted status with a rejected outcome", () => ({ resultExtra: { outcome: "rejected" } })],
      ["a card created by another agent", () => ({ createdByAgentId: f.ids.other })],
      ["a card on another issue", () => ({ issueId: f.otherIssue.id })],
      ["a card for another task", () => ({ taskKey: f.noSessionTask.id })],
      ["a card for another target agent", () => ({ targetAgentId: f.ids.other })],
      ["a card made in this same run", () => ({ sourceRunId: f.liveRun.id })],
      ["a card with no source run", () => ({ sourceRunId: null })],
      ["an expired card", () => ({ resolvedAt: new Date(Date.now() - TASK_SESSION_SELECTION_AUTHORITY_TTL_MS - 60_000) })],
      ["a card resolved in the future", () => ({ resolvedAt: new Date(Date.now() + 10 * 60_000) })],
      ["an already consumed card", () => ({ resultExtra: { consumedByRunId: f.cardRun.id, consumedAt: new Date().toISOString() } })],
      ["a card whose text does not name the task", () => ({ prompt: "Let Caller read Targetina's session selection." })],
      ["a card naming only a longer task identifier", () => ({ prompt: `Let Caller read Targetina's selection for ${f.task.identifier}1.` })],
      ["a card naming only a longer agent name", () => ({ prompt: `Let Caller read Targetinas selection for ${f.task.identifier}.` })],
      ["a card whose text does not name the target agent", () => ({ prompt: `Let Caller read a session selection for ${f.task.identifier}.` })],
      ["a card without a custom target", () => ({ payload: { version: 1, prompt: `Targetina ${f.task.identifier}`, target: { type: "issue_document", key: taskSessionSelectionTargetKey(f.ids.target, f.task.id) } } as any })],
    ];
    it.each(cases)("%s", async (_label, build) => {
      const authority = await card(build());
      const before = await consumed(authority.id);
      expectRefusal(await request(appFor(db, caller())).get(selectionUrl()), AUTHORITY);
      expect(await consumed(authority.id)).toBe(before);
      expect(before).not.toBe(f.liveRun.id);
    });
    it("no card at all", async () => {
      expectRefusal(await request(appFor(db, caller())).get(selectionUrl()), AUTHORITY);
    });
  });

  describe("other callers and runs are refused, before any session is read", () => {
    const cases: Array<[string, () => { actor: Actor; url?: string }, string]> = [
      ["an agent API key (unsigned run header)", () => ({ actor: caller({ source: "agent_key" } as any) }), "caller_not_signed_run"],
      ["a restricted key scope", () => ({ actor: caller({ keyScope: { kind: "task_bridge" } } as any) }), "caller_scope_restricted"],
      ["no run id", () => ({ actor: caller({ runId: undefined }) }), "caller_not_signed_run"],
      ["a finished run", () => ({ actor: caller({ runId: f.finishedRun.id }) }), "caller_run_not_live"],
      ["a live run on another issue", () => ({ actor: caller({ runId: f.liveRunOtherIssue.id }) }), AUTHORITY],
      ["a live run with no issue", () => ({ actor: caller({ runId: f.liveRunNoIssue.id }) }), "caller_run_has_no_issue"],
      ["another agent's live run", () => ({ actor: caller({ runId: f.otherAgentLiveRun.id }) }), "caller_run_not_live"],
      ["another agent holding a run on the card's issue", () => ({ actor: caller({ agentId: f.ids.other, runId: f.otherAgentLiveRun.id }) }), AUTHORITY],
      ["a caller from another company", () => ({ actor: caller({ companyId: f.foreignCompanyId }) }), "target_agent_outside_company"],
      ["a target agent in another company", () => ({ actor: caller(), url: selectionUrl(f.task.id, f.ids.foreign) }), "target_agent_outside_company"],
      ["a task in another company", () => ({ actor: caller(), url: selectionUrl(f.foreignTask.id) }), "task_not_found"],
      ["a task id that is no issue", () => ({ actor: caller(), url: selectionUrl(randomUUID()) }), "task_not_found"],
      ["a responsible user without membership", () => ({ actor: caller({ onBehalfOfUserId: f.boardUserId, onBehalfOfMemberships: [] } as any) }), "responsible_user_unavailable"],
    ];
    it.each(cases)("%s", async (_label, build, stage) => {
      const authority = await card();
      const { actor, url } = build();
      expectRefusal(await request(appFor(db, actor)).get(url ?? selectionUrl()), stage);
      expect(await consumed(authority.id)).toBeNull();
    });

    it("a private task the caller cannot read, even with a matching card", async () => {
      const decision = await accessService(db).decide({
        actor: caller(), action: "issue:read",
        resource: { type: "issue", companyId: f.companyId, issueId: f.privateTask.id },
      });
      expect(decision.allowed).toBe(false); // control: the fixture really is private to the caller
      const authority = await card({ taskKey: f.privateTask.id });
      const res = await request(appFor(db, caller())).get(selectionUrl(f.privateTask.id));
      expectRefusal(res, "task_not_readable");
      expect(JSON.stringify(res.body)).not.toContain("private-session");
      expect(await consumed(authority.id)).toBeNull();
    });
  });

  it.each([
    ["a non-UUID taskKey", (u: string) => u.replace(/taskKey=[^&]+/, "taskKey=heartbeat")],
    ["a missing taskKey", (u: string) => u.replace(/&taskKey=[^&]+/, "")],
    ["an extra query key", (u: string) => `${u}&limit=1000`],
    ["a repeated taskKey", (u: string) => `${u}&taskKey=${randomUUID()}`],
  ])("a malformed request (%s) is 400 and spends nothing", async (_label, mutate) => {
    const authority = await card();
    const res = await request(appFor(db, caller())).get(mutate(selectionUrl()));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("task_session_selection_invalid_request");
    expect(JSON.stringify(res.body)).not.toContain(SESSION_ID);
    expect(await consumed(authority.id)).toBeNull();
  });

  describe("through the real auth middleware", () => {
    const saved = { secret: process.env.PAPERCLIP_AGENT_JWT_SECRET, ttl: process.env.PAPERCLIP_AGENT_JWT_TTL_SECONDS };
    beforeAll(() => {
      process.env.PAPERCLIP_AGENT_JWT_SECRET = "mer2199-disposable-secret";
      process.env.PAPERCLIP_AGENT_JWT_TTL_SECONDS = "3600";
    });
    afterAll(() => {
      if (saved.secret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
      else process.env.PAPERCLIP_AGENT_JWT_SECRET = saved.secret;
      if (saved.ttl === undefined) delete process.env.PAPERCLIP_AGENT_JWT_TTL_SECONDS;
      else process.env.PAPERCLIP_AGENT_JWT_TTL_SECONDS = saved.ttl;
    });
    function realApp() {
      const app = express();
      app.use(express.json());
      app.use(actorMiddleware(db, { deploymentMode: "authenticated" }));
      app.use("/api", agentRoutes(db));
      app.use(errorHandler);
      return app;
    }

    it("serves a signed run JWT, refuses its mismatched run header, and refuses an API key's unsigned run header", async () => {
      const authority = await card();
      const app = realApp();
      const jwt = createLocalAgentJwt(f.ids.caller, f.companyId, "hermes_local", f.liveRun.id, null);
      expect(jwt).toBeTruthy();

      const mismatch = await request(app).get(selectionUrl())
        .set("Authorization", `Bearer ${jwt}`).set("X-Paperclip-Run-Id", f.finishedRun.id);
      expect(mismatch.status).toBe(422);
      expect(await consumed(authority.id)).toBeNull();

      const plaintext = `mer2199-key-${randomUUID()}`;
      // A fully valid key (responsible user with an active membership): only its run header is unsigned.
      await db.insert(companyMemberships).values({
        companyId: f.companyId, principalType: "user", principalId: f.boardUserId, membershipRole: "operator",
      });
      await db.insert(agentApiKeys).values({
        companyId: f.companyId, agentId: f.ids.caller, name: "MER-2199 key", responsibleUserId: f.boardUserId,
        keyHash: createHash("sha256").update(plaintext).digest("hex"),
      });
      const keyed = await request(app).get(selectionUrl())
        .set("Authorization", `Bearer ${plaintext}`).set("X-Paperclip-Run-Id", f.liveRun.id);
      expectRefusal(keyed, "caller_not_signed_run");
      expect(await consumed(authority.id)).toBeNull();

      const signed = await request(app).get(selectionUrl())
        .set("Authorization", `Bearer ${jwt}`).set("X-Paperclip-Run-Id", f.liveRun.id);
      expect(signed.status).toBe(200);
      expect(signed.body).toMatchObject({ status: "selected", selection: { sessionId: SESSION_ID, lastRunId: f.targetRun.id } });
      expect(await consumed(authority.id)).toBe(f.liveRun.id);

      // A Stop on the same run: the middleware refuses its writes; this read refuses too.
      const another = await card();
      await db.update(heartbeatRuns).set({ resultJson: { executionCancellation: { state: "requested" } } })
        .where(eq(heartbeatRuns.id, f.liveRun.id));
      const write = await request(app).post(`/api/agents/${f.ids.target}/runtime-state/reset-session`)
        .set("Authorization", `Bearer ${jwt}`).send({});
      expect(write.status).toBe(403);
      expect(write.body.code).toBe("agent_run_cancelled");
      expectRefusal(await request(app).get(selectionUrl()).set("Authorization", `Bearer ${jwt}`), "caller_run_stop_requested");
      expect(await consumed(another.id)).toBeNull();

      // The same signed run still gets the board-only denial everywhere else.
      const full = await request(app).get(`/api/agents/${f.ids.target}/task-sessions`).set("Authorization", `Bearer ${jwt}`);
      expect(full.status).toBe(403);
      expect(full.body.code).toBe("board_access_required");
    });
  });

  describe("a run with a Stop requested (MER-2274 F1)", () => {
    it("is refused before any spend, as Paperclip refuses its writes", async () => {
      await db.update(heartbeatRuns).set({ resultJson: { executionCancellation: { state: "requested" } } })
        .where(eq(heartbeatRuns.id, f.liveRun.id));
      const authority = await card();
      expectRefusal(await request(appFor(db, caller())).get(selectionUrl()), "caller_run_stop_requested");
      expect(await consumed(authority.id)).toBeNull();
    });
  });

  describe("every condition is rechecked at the spend (MER-2274 F2-F4)", () => {
    async function waitBlocked(count = 1) {
      for (let i = 0; i < 400; i += 1) {
        const rows = await db.execute(sql`select count(*)::int as n from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database()`) as unknown as Array<{ n: number }>;
        if (rows[0]!.n >= count) return rows[0]!.n;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return 0;
    }
    /** An ordinary writer holds the card row; `during` runs while the read waits at its spend. */
    async function blockedRead(cardId: string, during: () => Promise<void>, lockRunInstead = false) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => { locked = resolve; });
      const holder = db.transaction(async (tx) => {
        if (lockRunInstead) {
          // An ordinary run-row writer (no Stop): the read waits at its FOR SHARE run recheck.
          await tx.execute(sql`update heartbeat_runs set updated_at = now() where id = ${f.liveRun.id}`);
        } else {
          await tx.execute(sql`select id from issue_thread_interactions where id = ${cardId} for update`);
        }
        locked();
        await gate;
      });
      await isLocked;
      const pending = request(appFor(db, caller())).get(selectionUrl()).then((x) => x);
      let blocked = 0;
      try {
        blocked = await waitBlocked(1);
        await during();
      } finally {
        // Always free the holder, so a failed expectation never wedges the database.
        release();
        await holder;
      }
      return { blocked, res: await pending };
    }

    const cases: Array<[string, () => Promise<void>, string]> = [
      ["the run is cancelled", async () => {
        await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.liveRun.id));
      }, "caller_run_revoked_at_spend"],
      ["a Stop is requested", async () => {
        await db.update(heartbeatRuns).set({ resultJson: { executionCancellation: { state: "requested" } } })
          .where(eq(heartbeatRuns.id, f.liveRun.id));
      }, "caller_run_revoked_at_spend"],
      ["the run finishes", async () => {
        await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.liveRun.id));
      }, "caller_run_not_live_at_spend"],
      ["the task moves to another company", async () => {
        await db.update(issues).set({ companyId: f.foreignCompanyId }).where(eq(issues.id, f.task.id));
      }, "task_not_found_at_spend"],
      ["the task moves into a private project", async () => {
        const [privateProject] = await db.select({ id: projects.id }).from(projects)
          .where(eq(projects.id, f.privateTask.projectId!));
        await db.update(issues).set({ projectId: privateProject!.id }).where(eq(issues.id, f.task.id));
        const decision = await accessService(db).decide({
          actor: caller(), action: "issue:read",
          resource: { type: "issue", companyId: f.companyId, issueId: f.task.id },
        });
        expect(decision.allowed).toBe(false); // control: the change really made it unreadable
      }, "task_not_readable_at_spend"],
    ];
    it.each(cases)("refuses and leaves the card unspent when, while the read waits, %s", async (_label, during, stage) => {
      const authority = await card();
      const { blocked, res } = await blockedRead(authority.id, during);
      expect(blocked).toBe(1);
      expectRefusal(res, stage);
      expect(await consumed(authority.id)).toBeNull();
    }, 30_000);

    const cardChanges: Array<[string, () => Record<string, unknown>]> = [
      ["cancelled", () => ({ status: "cancelled" })],
      ["reopened to any resolver", () => ({ effectiveResolverPolicy: "anyone" })],
      ["left with no resolving user", () => ({ resolvedByUserId: null })],
      ["marked resolved by an agent", () => ({ resolvedByAgentId: f.ids.other })],
      ["moved to another issue", () => ({ issueId: f.otherIssue.id })],
      ["re-attributed to another agent", () => ({ createdByAgentId: f.ids.other })],
      ["changed to another kind", () => ({ kind: "ask_user_questions" })],
      ["retargeted to another task", () => ({ payload: { version: 1, prompt: `Targetina ${f.task.identifier}`,
        target: { type: "custom", key: taskSessionSelectionTargetKey(f.ids.target, f.noSessionTask.id) } } })],
      ["given a rejected outcome", () => ({ result: { version: 1, outcome: "rejected" } })],
      ["spent by another run", () => ({ result: { version: 1, outcome: "accepted", consumedByRunId: f.cardRun.id } })],
      ["given a non-custom target with the same key", () => ({ payload: { version: 1,
        prompt: `Let Caller read Targetina's selection for ${f.task.identifier}, once.`,
        target: { type: "issue_document", key: taskSessionSelectionTargetKey(f.ids.target, f.task.id) } } })],
      ["reworded so it no longer names the task", () => ({ payload: { version: 1,
        prompt: "Let Caller read Targetina's selection, once.",
        target: { type: "custom", key: taskSessionSelectionTargetKey(f.ids.target, f.task.id) } } })],
      ["left with no source run", () => ({ sourceRunId: null })],
      ["re-attributed to the reading run", () => ({ sourceRunId: f.liveRun.id })],
    ];
    it.each(cardChanges)("refuses at the spend when the card is %s while the read waits", async (_label, change) => {
      const authority = await card();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => { locked = resolve; });
      const holder = db.transaction(async (tx) => {
        await tx.execute(sql`select id from issue_thread_interactions where id = ${authority.id} for update`);
        locked();
        await gate;
        await tx.update(issueThreadInteractions).set(change() as never).where(eq(issueThreadInteractions.id, authority.id));
      });
      await isLocked;
      const pending = request(appFor(db, caller())).get(selectionUrl()).then((x) => x);
      let blocked = 0;
      try {
        blocked = await waitBlocked(1);
      } finally {
        release();
        await holder;
      }
      expect(blocked).toBe(1);
      expectRefusal(await pending, "authority_lost_at_spend");
      expect(await consumed(authority.id)).not.toBe(f.liveRun.id);
    });

    it("refuses when the 24-hour authority expires while the read waits", async () => {
      const resolvedAt = new Date(Date.now() - TASK_SESSION_SELECTION_AUTHORITY_TTL_MS + 2_500);
      const authority = await card({ resolvedAt });
      const { blocked, res } = await blockedRead(authority.id, async () => {
        while (Date.now() < resolvedAt.getTime() + TASK_SESSION_SELECTION_AUTHORITY_TTL_MS + 1_000) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      });
      expect(blocked).toBe(1);
      expectRefusal(res, "authority_expired_at_spend");
      expect(await consumed(authority.id)).toBeNull();
    }, 30_000);

    it("refuses when the authority expires while the read waits on the run row (MER-2278 R2-1)", async () => {
      const resolvedAt = new Date(Date.now() - TASK_SESSION_SELECTION_AUTHORITY_TTL_MS + 2_500);
      const authority = await card({ resolvedAt });
      const { blocked, res } = await blockedRead(authority.id, async () => {
        while (Date.now() < resolvedAt.getTime() + TASK_SESSION_SELECTION_AUTHORITY_TTL_MS + 1_000) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }, true);
      expect(blocked).toBe(1);
      expectRefusal(res, "authority_expired_at_spend");
      expect(await consumed(authority.id)).toBeNull();
    }, 30_000);

    it("control: a read that waits on an ordinary run-row writer, with nothing expiring, is served", async () => {
      const authority = await card();
      const { blocked, res } = await blockedRead(authority.id, async () => {}, true);
      expect(blocked).toBe(1);
      expect(res.status).toBe(200);
      expect(await consumed(authority.id)).toBe(f.liveRun.id);
    }, 30_000);

    it("control: with nothing changed while it waits, the read is served", async () => {
      const authority = await card();
      const { blocked, res } = await blockedRead(authority.id, async () => {});
      expect(blocked).toBe(1);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("selected");
      expect(await consumed(authority.id)).toBe(f.liveRun.id);
    }, 30_000);
  });

  it("rolls the spend back on a failed session read, with a generic 500", async () => {
    const authority = await card();
    await db.execute(sql`alter table agent_task_sessions rename column session_params_json to session_params_json_mer2199`);
    let res: request.Response;
    try {
      res = await request(appFor(db, caller())).get(selectionUrl());
    } finally {
      await db.execute(sql`alter table agent_task_sessions rename column session_params_json_mer2199 to session_params_json`);
    }
    expect(res!.status).toBe(500);
    expect(JSON.stringify(res!.body)).not.toMatch(/session_params_json|select|agent_task_sessions|SECRET/i);
    expect(await consumed(authority.id)).toBeNull();
    expect((await request(appFor(db, caller())).get(selectionUrl())).status).toBe(200);
  });

  it("finds the matching card among many newer accepted cards for other targets on the issue", async () => {
    const authority = await card({ resolvedAt: new Date(Date.now() - 10 * 60_000) });
    for (let n = 0; n < 12; n += 1) {
      await card({ taskKey: f.noSessionTask.id, resolvedAt: new Date(Date.now() - (n + 1) * 1_000) });
    }
    const res = await request(appFor(db, caller())).get(selectionUrl());
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("selected");
    expect(await consumed(authority.id)).toBe(f.liveRun.id);
  });

  it("merges the spend marker into the card result without dropping other fields", async () => {
    const authority = await card({ resultExtra: { note: "kept" } });
    expect((await request(appFor(db, caller())).get(selectionUrl())).status).toBe(200);
    const [row] = await db.select({ result: issueThreadInteractions.result }).from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, authority.id));
    expect(row!.result).toMatchObject({ version: 1, outcome: "accepted", note: "kept", consumedByRunId: f.liveRun.id });
  });

  it("serves one read in total across two live runs of the caller", async () => {
    const authority = await card();
    const [secondRun] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.ids.caller, status: "running", contextSnapshot: { issueId: f.finding.id },
    }).returning();
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => request(appFor(db, caller())).get(selectionUrl())),
      ...Array.from({ length: 4 }, () => request(appFor(db, caller({ runId: secondRun!.id }))).get(selectionUrl())),
    ]);
    expect(results.filter((res) => res.status === 200)).toHaveLength(1);
    for (const res of results.filter((r) => r.status !== 200)) expectRefusal(res);
    expect([f.liveRun.id, secondRun!.id]).toContain(await consumed(authority.id));
  });

  it("honours a card made by the real service and accepted by a user, and refuses one accepted by relaying a comment", async () => {
    const svc = issueThreadInteractionService(db);
    const issue = { id: f.finding.id, companyId: f.companyId, projectId: null, goalId: null, status: "in_progress" };
    const input = (key: string) => ({
      kind: "request_confirmation" as const, resolverPolicy: "human_only" as const, continuationPolicy: "wake_assignee" as const,
      idempotencyKey: `mer2199-${key}`, sourceRunId: f.cardRun.id,
      payload: { version: 1 as const, prompt: `Let Caller read Targetina's selection for ${f.task.identifier}, once.`,
        target: { type: "custom" as const, key: taskSessionSelectionTargetKey(f.ids.target, f.task.id) } },
    });
    const idOf = (created: unknown) =>
      ((created as { interaction?: { id: string } }).interaction ?? (created as { id: string })).id;

    const relayed = idOf(await svc.create(issue, input("relay") as never, { agentId: f.ids.caller, userId: null } as never));
    await svc.acceptInteraction(issue, relayed, {} as never,
      { agentId: f.ids.caller, runId: f.liveRun.id, relayedHumanUserId: f.boardUserId } as never);
    const [relayRow] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, relayed));
    expect(relayRow).toMatchObject({ status: "accepted", resolvedByUserId: null });
    expect(relayRow!.resolvedByAgentId).toBeTruthy();
    expectRefusal(await request(appFor(db, caller())).get(selectionUrl()), AUTHORITY);

    const human = idOf(await svc.create(issue, input("human") as never, { agentId: f.ids.caller, userId: null } as never));
    await svc.acceptInteraction(issue, human, {} as never, { userId: f.boardUserId } as never);
    const [humanRow] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, human));
    expect(humanRow).toMatchObject({
      status: "accepted", effectiveResolverPolicy: "human_only", resolvedByUserId: f.boardUserId,
      resolvedByAgentId: null, sourceRunId: f.cardRun.id, createdByAgentId: f.ids.caller,
    });
    const res = await request(appFor(db, caller())).get(selectionUrl());
    expect(res.status).toBe(200);
    expect(await consumed(human)).toBe(f.liveRun.id);
    expect(await consumed(relayed)).toBeNull();
  });

  describe("board-only controls are unchanged", () => {
    it("an agent's full listing, other views, runtime state and every reset stay board-only, card or not", async () => {
      const authority = await card();
      const app = appFor(db, caller());
      for (const res of [
        await request(app).get(`/api/agents/${f.ids.target}/task-sessions`),
        await request(app).get(`/api/agents/${f.ids.target}/task-sessions?view=full&taskKey=${f.task.id}`),
        await request(app).get(`/api/agents/${f.ids.target}/task-sessions?taskKey=${f.task.id}`),
        await request(app).get(`/api/agents/${f.ids.target}/runtime-state`),
        await request(app).post(`/api/agents/${f.ids.target}/runtime-state/reset-session`).send({ taskKey: f.task.id }),
        await request(app).post(`/api/agents/${f.ids.target}/runtime-state/reset-session`).send({}),
      ]) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe("board_access_required");
        expect(JSON.stringify(res.body)).not.toContain(SESSION_ID);
      }
      expect(await consumed(authority.id)).toBeNull();
      const rows = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.taskKey, f.task.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.sessionParamsJson).toMatchObject({ sessionId: SESSION_ID });
    });

    it("the board keeps its full, redacted listing (a view parameter changes nothing)", async () => {
      const app = appFor(db, board());
      for (const url of [
        `/api/agents/${f.ids.target}/task-sessions`,
        `/api/agents/${f.ids.target}/task-sessions?view=selection&taskKey=${f.task.id}`,
      ]) {
        const res = await request(app).get(url);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body)).toBe(true);
        expect(res.body.length).toBeGreaterThanOrEqual(3);
      }
    });
  });
});
