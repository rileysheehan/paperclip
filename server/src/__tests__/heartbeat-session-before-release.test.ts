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

// MER-2581: a same-issue wake deferred behind a running predecessor is
// promoted the moment the predecessor releases the issue. If the predecessor
// saves its task session only after that release, the successor reads the
// older row (or none) and starts a fresh session it did not need.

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

// Holds the first step of the predecessor's session save (its runtime-state
// update) for a while. A successor promoted before the save is then
// guaranteed to read the old task-session row (a deterministic race). The
// task-session upsert itself locks the issue row, which a promoted successor
// also waits on, so slowing that write would hide the race instead.
async function slowTaskSessionWrites(db: ReturnType<typeof createDb>, seconds: number) {
  await db.execute(sql.raw(`
    CREATE OR REPLACE FUNCTION mer2581_slow_task_session_write() RETURNS trigger AS $$
    BEGIN
      PERFORM pg_sleep(${seconds});
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS mer2581_slow_task_session_write ON agent_runtime_state;
    CREATE TRIGGER mer2581_slow_task_session_write
      BEFORE UPDATE ON agent_runtime_state
      FOR EACH ROW WHEN (NEW.last_run_status IS DISTINCT FROM 'running' AND NEW.last_run_id IS NOT NULL)
      EXECUTE FUNCTION mer2581_slow_task_session_write();
  `));
}

async function restoreTaskSessionWrites(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    DROP TRIGGER IF EXISTS mer2581_slow_task_session_write ON agent_runtime_state;
    DROP FUNCTION IF EXISTS mer2581_slow_task_session_write();
  `));
}

function parseRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

type AdapterCall = { runtime?: { sessionId?: string | null; sessionParams?: Record<string, unknown> | null } };

describeEmbeddedPostgres("heartbeat task session is saved before the issue is released", () => {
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
    await restoreTaskSessionWrites(db);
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

  async function seed(name: string) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name,
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Session keeper", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Keep one session across a queued follow-up", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: "responsible-user" });
    return { companyId, agentId, issueId };
  }

  async function runPredecessorWithQueuedFollowUp(
    ids: { companyId: string; agentId: string; issueId: string },
    predecessorResult: () => Record<string, unknown>,
  ) {
    let finishPredecessor!: () => void;
    const predecessorFinished = new Promise<void>((resolve) => { finishPredecessor = resolve; });
    const calls: Array<{ runId: string | null; runtime: AdapterCall["runtime"] }> = [];
    // Each turn posts its own comment, so no comment-policy retry run joins in.
    const startTurn = async (ctx: unknown) => {
      const [running] = await db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, ids.companyId), eq(heartbeatRuns.status, "running")));
      calls.push({ runId: running?.id ?? null, runtime: (ctx as AdapterCall).runtime });
      return running?.id ?? null;
    };
    const comment = async (runId: string | null, body: string) => {
      if (runId) await db.insert(issueComments).values({ companyId: ids.companyId, issueId: ids.issueId,
        authorAgentId: ids.agentId, authorType: "agent", createdByRunId: runId, body });
    };
    mockAdapterExecute.mockImplementationOnce(async (ctx: unknown) => {
      const runId = await startTurn(ctx);
      await predecessorFinished;
      await comment(runId, "Started over on the new configuration.");
      return predecessorResult() as never;
    });
    mockAdapterExecute.mockImplementation(async (ctx: unknown) => {
      const runId = await startTurn(ctx);
      await comment(runId, "Picked up the follow-up.");
      return {
        exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Follow-up done.", provider: "test", model: "test-model",
        sessionId: "session-follow-up", sessionParams: { sessionId: "session-follow-up" }, sessionDisplayId: "session-follow-up",
      } as never;
    });
    try {
      const predecessor = await heartbeat.wakeup(ids.agentId, { source: "assignment", triggerDetail: "system",
        reason: "issue_assigned", payload: { issueId: ids.issueId },
        contextSnapshot: { issueId: ids.issueId, wakeReason: "issue_assigned" } });
      expect(predecessor).not.toBeNull();
      expect(await waitForCondition(async () => calls.length === 1, 30_000)).toBe(true);
      const [userComment] = await db.insert(issueComments).values({ companyId: ids.companyId, issueId: ids.issueId,
        authorUserId: "responsible-user", body: "One more thing while you're on it." }).returning();
      await heartbeat.wakeup(ids.agentId, { source: "automation", triggerDetail: "system",
        reason: "issue_commented", payload: { issueId: ids.issueId, commentId: userComment!.id },
        contextSnapshot: { issueId: ids.issueId, wakeReason: "issue_commented", commentId: userComment!.id, wakeCommentId: userComment!.id } });
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, ids.companyId));
      expect(wakes.filter((row) => row.status === "deferred_issue_execution"),
        JSON.stringify(wakes.map((row) => ({ status: row.status, reason: row.reason, runId: row.runId, error: row.error })))).toHaveLength(1);
      await slowTaskSessionWrites(db, 1.5);
      finishPredecessor();
      expect(await waitForCondition(async () => calls.length >= 2, 20_000)).toBe(true);
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, ids.companyId));
      const first = runs.find((run) => run.id === predecessor!.id)!;
      const successor = runs.find((run) => run.id !== predecessor!.id &&
        parseRecord(run.contextSnapshot).wakeCommentId === userComment!.id);
      expect(successor, JSON.stringify(runs.map((run) => ({ id: run.id, status: run.status,
        wakeReason: parseRecord(run.contextSnapshot).wakeReason, startedAt: run.startedAt })))).toBeDefined();
      expect(successor!.startedAt!.getTime()).toBeGreaterThanOrEqual(first.finishedAt!.getTime());
      const successorCall = calls.find((call) => call.runId === successor!.id);
      expect(successorCall, JSON.stringify(calls)).toBeDefined();
      return { predecessor: first, successor: successor!, successorCall: successorCall! };
    } finally {
      finishPredecessor();
    }
  }

  it("resumes the session a succeeded predecessor saved when a queued same-issue wake is promoted", async () => {
    const ids = await seed("Session before release (succeeded)");
    // The session saved before a configuration change: the predecessor must
    // not resume it, and the promoted successor must not read it either.
    await db.insert(agentTaskSessions).values({ companyId: ids.companyId, agentId: ids.agentId, adapterType: "codex_local",
      taskKey: ids.issueId, sessionParamsJson: { sessionId: "session-old" }, sessionDisplayId: "session-old" });
    const { predecessor, successorCall } = await runPredecessorWithQueuedFollowUp(ids, () => ({
      exitCode: 0, signal: null, timedOut: false, errorMessage: null,
      summary: "Started a new session.", provider: "test", model: "test-model",
      sessionId: "session-new", sessionParams: { sessionId: "session-new" }, sessionDisplayId: "session-new",
    }));
    expect(predecessor.status).toBe("succeeded");
    expect(successorCall.runtime?.sessionId).toBe("session-new");
    expect(successorCall.runtime?.sessionParams).toMatchObject({ sessionId: "session-new" });
    const [row] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, ids.agentId));
    expect(row?.sessionDisplayId).toBe("session-follow-up");
  }, 60_000);
});
