import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

// MER-2581: once a run's terminal status is written, the issue's next wake can
// start: a wake deferred behind the run is promoted when the issue is released,
// and a wake that arrives after the terminal write treats the run's lock as
// stale. Either one must resume the session the run just produced. Paperclip
// used to save that session only after release, so the next wake read the
// older row and started a fresh session it did not need.

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Session-before-release test run.",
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

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_DEPENDENCY_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

function parseRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

type Runtime = { sessionId?: string | null; sessionParams?: Record<string, unknown> | null };
type Call = { runId: string | null; runtime: Runtime | undefined };
type Ids = { companyId: string; agentId: string; issueId: string };

// Fault injection, removed after each test. Each one only delays or fails a
// write; none changes what Paperclip writes.
const TRIGGERS = {
  // A finished run's runtime-state update: on the old code the first step of
  // the session save, after release and outside the issue-row lock that the
  // task-session write itself takes (slowing that write would hide the race).
  slowRuntimeState: (seconds: number) => `
    CREATE OR REPLACE FUNCTION mer2581_delay() RETURNS trigger AS $$
    BEGIN PERFORM pg_sleep(${seconds}); RETURN NEW; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER mer2581_fault BEFORE UPDATE ON agent_runtime_state
      FOR EACH ROW WHEN (NEW.last_run_status IS DISTINCT FROM 'running' AND NEW.last_run_id IS NOT NULL)
      EXECUTE FUNCTION mer2581_delay();`,
  // A run's wake-request completion: right after its terminal status write and
  // before the issue is released, so the run is terminal while it still holds
  // the issue's execution lock.
  slowWakeCompletion: (seconds: number) => `
    CREATE OR REPLACE FUNCTION mer2581_delay() RETURNS trigger AS $$
    BEGIN PERFORM pg_sleep(${seconds}); RETURN NEW; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER mer2581_fault BEFORE UPDATE ON agent_wakeup_requests
      FOR EACH ROW WHEN (NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed')
      EXECUTE FUNCTION mer2581_delay();`,
  // The next task-session write fails once (a transient database error).
  failNextTaskSessionWrite: () => `
    CREATE SEQUENCE mer2581_writes;
    CREATE OR REPLACE FUNCTION mer2581_fail_once() RETURNS trigger AS $$
    BEGIN
      IF nextval('mer2581_writes') = 1 THEN RAISE EXCEPTION 'mer2581 transient task-session write failure'; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    CREATE TRIGGER mer2581_fault BEFORE INSERT OR UPDATE ON agent_task_sessions
      FOR EACH ROW EXECUTE FUNCTION mer2581_fail_once();`,
};

async function clearFaults(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    DROP TRIGGER IF EXISTS mer2581_fault ON agent_runtime_state;
    DROP TRIGGER IF EXISTS mer2581_fault ON agent_wakeup_requests;
    DROP TRIGGER IF EXISTS mer2581_fault ON agent_task_sessions;
    DROP FUNCTION IF EXISTS mer2581_delay();
    DROP FUNCTION IF EXISTS mer2581_fail_once();
    DROP SEQUENCE IF EXISTS mer2581_writes;
  `));
}

describeEmbeddedPostgres("heartbeat publishes a run's task session before its issue's next wake can start", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-session-before-release-");
    db = createDb(external ?? tempDb!.connectionString);
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    await clearFaults(db);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
      if (!runs.some((run) => run.status === "queued" || run.status === "running")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await heartbeat.drainActiveRunExecutions();
    mockAdapterExecute.mockReset();
    runningProcesses.clear();
    await db.delete(environmentLeases);
    await db.delete(agentTaskSessions);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.delete(authUsers).where(eq(authUsers.id, "responsible-user"));
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seed(name: string, model = "model-a"): Promise<Ids> {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name,
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Session keeper", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: { model }, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Keep one session across a queued follow-up", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: "responsible-user" });
    return { companyId, agentId, issueId };
  }

  // Every turn records the session it was given, posts its own comment (so no
  // comment-policy retry joins in) and reports a session: it resumes the one it
  // was given, or starts a new one when given none. `arm` sets up the next turn
  // only: a gate it waits on and the name of the session it starts if fresh.
  // Turns nobody armed (Paperclip's own disposition repairs) name theirs
  // `session-unarmed-<n>`, so an unexpected reset is visible.
  function scriptTurns(ids: Ids) {
    const calls: Call[] = [];
    let armed: { gate?: Promise<void>; fresh: string; rotate?: boolean } | null = null;
    mockAdapterExecute.mockImplementation(async (ctx: unknown) => {
      const [running] = await db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, ids.companyId), eq(heartbeatRuns.status, "running")));
      const runtime = (ctx as { runtime?: Runtime }).runtime;
      const step = armed ?? { fresh: `session-unarmed-${calls.length}` };
      armed = null;
      calls.push({ runId: running?.id ?? null, runtime });
      await step.gate;
      if (running) await db.insert(issueComments).values({ companyId: ids.companyId, issueId: ids.issueId,
        authorAgentId: ids.agentId, authorType: "agent", createdByRunId: running.id, body: "Turn done." });
      // A disposed turn: waiting on the person, so Paperclip schedules no
      // disposition repair of its own between the scripted wakes.
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, ids.issueId));
      const session = step.rotate ? step.fresh : runtime?.sessionId ?? step.fresh;
      return {
        exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Turn done.", provider: "test", model: "test-model",
        sessionId: session, sessionParams: { sessionId: session }, sessionDisplayId: session,
      } as never;
    });
    return { calls, arm: (next: { gate?: Promise<void>; fresh: string; rotate?: boolean }) => { armed = next; return calls.length; } };
  }

  async function assign(ids: Ids) {
    const run = await heartbeat.wakeup(ids.agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: ids.issueId }, contextSnapshot: { issueId: ids.issueId, wakeReason: "issue_assigned" } });
    expect(run).not.toBeNull();
    return run!;
  }

  async function comment(ids: Ids) {
    const [row] = await db.insert(issueComments).values({ companyId: ids.companyId, issueId: ids.issueId,
      authorUserId: "responsible-user", body: "One more thing." }).returning();
    await heartbeat.wakeup(ids.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: ids.issueId, commentId: row!.id },
      contextSnapshot: { issueId: ids.issueId, wakeReason: "issue_commented", commentId: row!.id, wakeCommentId: row!.id } });
  }

  async function settle(calls: Call[], n: number) {
    const reached = await waitForCondition(async () => calls.length >= n, 30_000);
    if (!reached) {
      const runs = await db.select().from(heartbeatRuns);
      const wakes = await db.select().from(agentWakeupRequests);
      const [issue] = await db.select().from(issues);
      expect(reached, JSON.stringify({ calls: calls.length, issue: { s: issue?.status, lock: issue?.executionRunId },
        runs: runs.map((r) => ({ id: r.id.slice(0, 8), s: r.status, e: r.error, c: r.errorCode, w: parseRecord(r.contextSnapshot).wakeReason,
          retry: (r as Record<string, unknown>).scheduledRetryAt, rr: (r as Record<string, unknown>).scheduledRetryReason })),
        wakes: wakes.map((w) => ({ s: w.status, r: w.reason, run: w.runId?.slice(0, 8), e: w.error })) }, null, 1)).toBe(true);
    }
    for (let i = 0; i < 200; i += 1) {
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
      if (!runs.some((run) => run.status === "queued" || run.status === "running")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await heartbeat.drainActiveRunExecutions();
  }

  async function savedSession(ids: Ids) {
    const [row] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, ids.agentId));
    return row?.sessionDisplayId ?? null;
  }

  async function deferredWakes(ids: Ids) {
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, ids.companyId));
    return wakes.filter((row) => row.status === "deferred_issue_execution");
  }

  function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => { open = resolve; });
    return { promise, open };
  }

  it("a wake deferred behind the run resumes the session the run just started", async () => {
    const ids = await seed("Deferred follow-up");
    await db.insert(agentTaskSessions).values({ companyId: ids.companyId, agentId: ids.agentId, adapterType: "codex_local",
      taskKey: ids.issueId, sessionParamsJson: { sessionId: "session-old" }, sessionDisplayId: "session-old" });
    const g = gate();
    const { calls, arm } = scriptTurns(ids);
    arm({ gate: g.promise, fresh: "session-new" });
    try {
      await assign(ids);
      expect(await waitForCondition(async () => calls.length === 1, 30_000)).toBe(true);
      await comment(ids);
      expect(await deferredWakes(ids)).toHaveLength(1);
      await db.execute(sql.raw(TRIGGERS.slowRuntimeState(1.5)));
      g.open();
      await settle(calls, 2);
    } finally { g.open(); }
    expect(calls[0]!.runtime?.sessionId ?? null).toBeNull();   // an assignment starts fresh by design
    expect(calls[1]!.runtime?.sessionId).toBe("session-new");
    expect(await savedSession(ids)).toBe("session-new");
  }, 60_000);

  it("a wake that arrives after the run's terminal status, while the run still holds the issue, resumes its session", async () => {
    const ids = await seed("Late arrival");
    const g = gate();
    const { calls, arm } = scriptTurns(ids);
    arm({ gate: g.promise, fresh: "session-new" });
    try {
      const predecessor = await assign(ids);
      expect(await waitForCondition(async () => calls.length === 1, 30_000)).toBe(true);
      await db.execute(sql.raw(TRIGGERS.slowWakeCompletion(2)));
      g.open();
      // Terminal and still the issue's execution-lock holder: the window the
      // old code left open between the terminal write and the session save.
      expect(await waitForCondition(async () => {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, predecessor.id));
        const [issue] = await db.select().from(issues).where(eq(issues.id, ids.issueId));
        return run?.status === "succeeded" && issue?.executionRunId === predecessor.id;
      }, 10_000)).toBe(true);
      await comment(ids);
      await settle(calls, 2);
    } finally { g.open(); }
    expect(calls[1]!.runtime?.sessionId).toBe("session-new");
  }, 60_000);

  it("a transient failure of the session write is retried before the next wake can start", async () => {
    const ids = await seed("Transient write failure");
    const g = gate();
    const { calls, arm } = scriptTurns(ids);
    arm({ gate: g.promise, fresh: "session-new" });
    try {
      await assign(ids);
      expect(await waitForCondition(async () => calls.length === 1, 30_000)).toBe(true);
      await comment(ids);
      expect(await deferredWakes(ids)).toHaveLength(1);
      await db.execute(sql.raw(TRIGGERS.failNextTaskSessionWrite()));
      // A retry that only lands after release must lose to the promoted wake.
      await db.execute(sql.raw(TRIGGERS.slowRuntimeState(1.5)));
      g.open();
      await settle(calls, 2);
    } finally { g.open(); }
    expect(calls[1]!.runtime?.sessionId).toBe("session-new");
    expect(await savedSession(ids)).toBe("session-new");
  }, 60_000);

  it("when another writer finishes the run first, the next wake is handed the session from before it", async () => {
    const ids = await seed("Conflicting terminal writer");
    const { calls, arm } = scriptTurns(ids);
    const g = gate();
    try {
      arm({ fresh: "session-a" });
      await assign(ids);
      await settle(calls, 1);
      expect(await savedSession(ids)).toBe("session-a");
      // The next turn reports a new session, but a reconciler marks its run
      // failed while it is still executing, so its own terminal write loses.
      const lost = arm({ gate: g.promise, fresh: "session-lost", rotate: true });
      await comment(ids);
      expect(await waitForCondition(async () => calls.length === lost + 1, 30_000)).toBe(true);
      const loser = calls[lost]!.runId!;
      await db.update(heartbeatRuns).set({ status: "failed", error: "reconciled elsewhere", errorCode: "process_lost",
        finishedAt: new Date() }).where(eq(heartbeatRuns.id, loser));
      g.open();
      await settle(calls, lost + 1);
      const [loserRow] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, loser));
      expect(loserRow?.error).toBe("reconciled elsewhere");                      // the conflicting writer won
      expect(await savedSession(ids)).toBe("session-a");
      const next = calls.length;
      arm({ fresh: "session-unexpected" });
      await comment(ids);
      await settle(calls, next + 1);
      expect(calls[next]!.runtime?.sessionId).toBe("session-a");                 // what its provider was handed
    } finally { g.open(); }
  }, 90_000);

  it("a model change resets once: the queued wake resumes, and a later real change still resets once", async () => {
    const ids = await seed("Model change", "model-a");
    const { calls, arm } = scriptTurns(ids);
    const g = gate();
    const sessions = (from: number, to = calls.length) => calls.slice(from, to).map((call) => call.runtime?.sessionId ?? null);
    try {
      arm({ fresh: "session-a" });
      await assign(ids);
      await settle(calls, 1);
      const sameConfig = calls.length;
      await comment(ids);
      await settle(calls, sameConfig + 1);
      expect(sessions(sameConfig)).toEqual(Array(calls.length - sameConfig).fill("session-a"));   // control: resumes

      await db.update(agents).set({ adapterConfig: { model: "model-b" } }).where(eq(agents.id, ids.agentId));
      const reset = arm({ gate: g.promise, fresh: "session-b" });
      await comment(ids);
      expect(await waitForCondition(async () => calls.length === reset + 1, 30_000)).toBe(true);
      await comment(ids);
      expect(await deferredWakes(ids)).toHaveLength(1);
      await db.execute(sql.raw(TRIGGERS.slowRuntimeState(1.5)));
      g.open();
      await settle(calls, reset + 2);
      await clearFaults(db);
      expect(sessions(reset, reset + 1)).toEqual([null]);                                         // resets once
      expect(sessions(reset + 1)).toEqual(Array(calls.length - reset - 1).fill("session-b"));    // ...only once
      expect(await savedSession(ids)).toBe("session-b");

      await db.update(agents).set({ adapterConfig: { model: "model-c" } }).where(eq(agents.id, ids.agentId));
      const later = arm({ fresh: "session-c" });
      await comment(ids);
      await settle(calls, later + 1);
      const after = calls.length;
      await comment(ids);
      await settle(calls, after + 1);
      expect(sessions(later, later + 1)).toEqual([null]);                                         // a real change resets
      expect(sessions(later + 1)).toEqual(Array(calls.length - later - 1).fill("session-c"));
    } finally { g.open(); }
  }, 120_000);
});
