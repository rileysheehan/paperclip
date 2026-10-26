import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { truncateTablesWithDeadlockRetry } from "./helpers/truncate-with-deadlock-retry.js";

// Only the identity read can be faulted; every other caller sees the real `ps`/procfs reader.
const fault = vi.hoisted(() => ({ unreadable: false, reads: 0 }));
vi.mock("../services/hot-restart.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/hot-restart.js")>();
  return {
    ...actual,
    readProcessStartedAt: async (...args: Parameters<typeof actual.readProcessStartedAt>) => {
      fault.reads += 1;
      if (fault.unreadable) throw new Error("fixture: process identity unreadable");
      return actual.readProcessStartedAt(...args);
    },
  };
});

const { readProcessStartedAt } = await import("../services/hot-restart.js");
const { getExecutionBlocker } = await import("../services/execution-blocker.js");
const { recordedOwnProcessIds } = await import("../services/conversation-continuation.js");
const { errorHandler } = await import("../middleware/index.js");
const { issueRoutes } = await import("../routes/issues.js");

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const children = new Set<ChildProcess>();
const groups = new Set<number>();

/** A detached child leads its own process group, as a provider process does (pgid === pid). */
function spawnGroupLeader(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  children.add(child);
  groups.add(child.pid!);
  return child;
}

/** A group whose leader exited (and was reaped) while a member still runs: the run's own group, alive. */
async function spawnOrphanedGroup(): Promise<number> {
  const leader = spawn("/bin/sh", ["-c", "sleep 60 & exit 0"], { detached: true, stdio: "ignore" });
  const pgid = leader.pid!;
  groups.add(pgid);
  await new Promise<void>(resolve => leader.once("exit", () => resolve()));
  return pgid;
}

/** A PID that no longer names any process. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise<void>(resolve => child.once("exit", () => resolve()));
  return child.pid!;
}

function probe(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function startedAt(pid: number) {
  return new Date(await readProcessStartedAt(pid));
}

/** The live MER-1371 shape: the number's current process started long after the run recorded its own. */
async function recycledStart(pid: number) {
  return new Date((await startedAt(pid)).getTime() - 2 * 24 * 3600_000);
}

if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping recycled process ownership tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

describeEmbeddedPostgres("recycled process ownership", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-recycled-process-ownership-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    fault.unreadable = false;
    for (const pgid of groups) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already gone */ } }
    groups.clear();
    children.clear();
    await truncateTablesWithDeadlockRetry(db, `TRUNCATE TABLE "issue_recovery_actions", "issue_comments",
      "activity_log", "heartbeat_run_events", "environment_leases", "agent_wakeup_requests", "heartbeat_runs",
      "issues", "agent_runtime_state", "agents", "companies" RESTART IDENTITY CASCADE`,
      { attempts: 10, delayMs: () => 100 });
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  type ProcessFields = { processPid?: number | null; processGroupId?: number | null; processStartedAt?: Date | null };

  async function seed() {
    const companyId = randomUUID();
    const ownerId = randomUUID();
    const auditorId = randomUUID();
    const issueId = randomUUID();
    const prefix = `RP${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Recycled Co", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values([ownerId, auditorId].map((id, i) => ({
      id, companyId, name: i ? "Auditor" : "Owner", role: "engineer", status: "idle",
      adapterType: "hermes_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    })));
    await db.insert(issues).values({ id: issueId, companyId, title: "Held repair", status: "blocked",
      priority: "medium", assigneeAgentId: ownerId, issueNumber: 1, identifier: `${prefix}-1` });
    return { companyId, ownerId, auditorId, issueId };
  }

  /** A cancelled legacy hermes_local run on the issue, like every live Mercury run. */
  async function seedRun(f: { companyId: string; issueId: string }, agentId: string, proc: ProcessFields,
    errorCode = "adapter_failed") {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({
      id, companyId: f.companyId, agentId, invocationSource: "assignment", status: "cancelled",
      runtimeMode: "legacy", errorCode, startedAt: new Date("2026-10-23T14:38:30Z"),
      finishedAt: new Date("2026-10-23T14:43:41Z"), contextSnapshot: { issueId: f.issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "hermes_local" } },
      processPid: proc.processPid ?? null, processGroupId: proc.processGroupId ?? null,
      processStartedAt: proc.processStartedAt ?? null,
    });
    return id;
  }

  /** A settled no-replay legacy hold on the owner's held run (MER-1367/MER-1371's action shape). */
  async function seedSettledHold(f: Awaited<ReturnType<typeof seed>>, held: ProcessFields = {}) {
    const runId = await seedRun(f, f.ownerId, held);
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog", status: "resolved",
      outcome: "blocked", ownerType: "board", returnOwnerAgentId: f.ownerId,
      cause: "legacy_execution_requires_reconciliation", fingerprint: runId,
      nextAction: "Inspect the stopped run and record observed effects.",
      evidence: { runId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
    }).returning();
    return { runId, actionId: action!.id };
  }

  function boardApp() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", source: "local_implicit", userId: "fixture-board-operator" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  const evidence = (runId: string) => ({ runId, providerStopped: true, actionOutcome: "mixed",
    outcomeEvidence: "Fixture only: diagnosis was read-only; one interrupted review turn was invoked and is not replayed." });

  describe("recordedOwnProcessIds", () => {
    it("drops a recycled PID and the group it led", async () => {
      const other = spawnGroupLeader();
      const run = { processPid: other.pid!, processGroupId: other.pid!, processStartedAt: await recycledStart(other.pid!) };
      expect(await recordedOwnProcessIds(run)).toEqual({ pid: null, group: null });
      expect(probe(-other.pid!)).toBe(true); // the newer process is untouched and still running
    });

    it("keeps a genuine PID and group", async () => {
      const own = spawnGroupLeader();
      const run = { processPid: own.pid!, processGroupId: own.pid!, processStartedAt: await startedAt(own.pid!) };
      expect(await recordedOwnProcessIds(run)).toEqual({ pid: own.pid, group: -own.pid! });
    });

    it.each([
      ["a fallback stamp taken after spawn", 3_000],
      ["a stamp in the same second", 500],
    ])("keeps a genuine PID and group recorded with %s", async (_label, laterBy) => {
      const own = spawnGroupLeader();
      const run = { processPid: own.pid!, processGroupId: own.pid!,
        processStartedAt: new Date((await startedAt(own.pid!)).getTime() + laterBy) };
      expect(await recordedOwnProcessIds(run)).toEqual({ pid: own.pid, group: -own.pid! });
    });

    it.each(["no recorded start", "unreadable start"])("keeps both ids with %s", async mode => {
      const other = spawnGroupLeader();
      const run = { processPid: other.pid!, processGroupId: other.pid!,
        processStartedAt: mode === "no recorded start" ? null : await recycledStart(other.pid!) };
      fault.unreadable = mode === "unreadable start";
      expect(await recordedOwnProcessIds(run)).toEqual({ pid: other.pid, group: -other.pid! });
    });

    it("never spawns an identity read for a stopped PID (issue reads walk every historical run)", async () => {
      const gone = await deadPid();
      fault.reads = 0;
      expect(await recordedOwnProcessIds({ processPid: gone, processGroupId: gone,
        processStartedAt: new Date("2026-10-23T14:38:38Z") })).toEqual({ pid: gone, group: -gone });
      expect(fault.reads).toBe(0);
    });

    it("keeps a group the run did not lead even when its PID was recycled", async () => {
      const other = spawnGroupLeader();
      const group = spawnGroupLeader();
      const run = { processPid: other.pid!, processGroupId: group.pid!, processStartedAt: await recycledStart(other.pid!) };
      expect(await recordedOwnProcessIds(run)).toEqual({ pid: null, group: -group.pid! });
    });
  });

  describe("owner-active projection (getExecutionBlocker)", () => {
    it("lets the settled legacy hold project when another run's PID and group were recycled (MER-1371 shape)", async () => {
      const f = await seed();
      const hold = await seedSettledHold(f, { processPid: await deadPid() });
      const other = spawnGroupLeader();
      await seedRun(f, f.auditorId, { processPid: other.pid!, processGroupId: other.pid!,
        processStartedAt: await recycledStart(other.pid!) }, "issue_reassigned");
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({
        cause: "legacy_execution_requires_reconciliation", recoveryActionId: hold.actionId, runId: hold.runId,
        canContinue: false, canRetry: false });
      expect(probe(other.pid!)).toBe(true);
    });

    it.each([
      ["genuine live leader", "genuine"],
      ["genuine live leader recorded with a fallback stamp after spawn", "fallback"],
      ["no recorded start", "no_start"],
      ["unreadable identity", "unreadable"],
      ["orphaned members of the run's own group", "orphaned"],
      ["recycled PID inside a live group the run did not lead", "foreign_group"],
    ])("still holds the task for %s", async (_label, mode) => {
      const f = await seed();
      await seedSettledHold(f, { processPid: await deadPid() });
      let proc: ProcessFields;
      if (mode === "orphaned") {
        const pgid = await spawnOrphanedGroup();
        proc = { processPid: pgid, processGroupId: pgid, processStartedAt: new Date("2026-10-23T14:38:38Z") };
        expect(probe(pgid)).toBe(false);
        expect(probe(-pgid)).toBe(true);
      } else if (mode === "foreign_group") {
        const other = spawnGroupLeader();
        const group = spawnGroupLeader();
        proc = { processPid: other.pid!, processGroupId: group.pid!, processStartedAt: await recycledStart(other.pid!) };
      } else {
        const child = spawnGroupLeader();
        proc = { processPid: child.pid!, processGroupId: child.pid!,
          processStartedAt: mode === "genuine" ? await startedAt(child.pid!)
            : mode === "fallback" ? new Date((await startedAt(child.pid!)).getTime() + 3_000)
            : mode === "no_start" ? null : await recycledStart(child.pid!) };
      }
      const runId = await seedRun(f, f.auditorId, proc, "issue_reassigned");
      fault.unreadable = mode === "unreadable";
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({
        cause: "execution_owner_active", runId, recoveryActionId: null });
    });

    it("projects no owner hold once the recorded process and group have stopped", async () => {
      const f = await seed();
      const hold = await seedSettledHold(f, { processPid: await deadPid() });
      const gone = await deadPid();
      await seedRun(f, f.auditorId, { processPid: gone, processGroupId: gone,
        processStartedAt: new Date("2026-10-23T14:38:38Z") }, "issue_reassigned");
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({
        cause: "legacy_execution_requires_reconciliation", recoveryActionId: hold.actionId });
    });
  });

  describe("settled-hold evidence (board reconciliation context and resolve)", () => {
    const contextUrl = (f: { issueId: string }, actionId: string) =>
      `/api/issues/${f.issueId}/recovery-actions/${actionId}/reconciliation-context`;

    it("offers the evidence context and accepts mixed evidence when the held run's own PID and group were recycled", async () => {
      const f = await seed();
      const other = spawnGroupLeader();
      const hold = await seedSettledHold(f, { processPid: other.pid!, processGroupId: other.pid!,
        processStartedAt: await recycledStart(other.pid!) });
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({
        cause: "legacy_execution_requires_reconciliation", recoveryActionId: hold.actionId });
      const app = boardApp();
      const ctx = await request(app).get(contextUrl(f, hold.actionId)).expect(200);
      expect(ctx.body).toMatchObject({ actionId: hold.actionId, runId: hold.runId, ownerAgentId: f.ownerId });
      const res = await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send({
        actionId: hold.actionId, outcome: "restored", sourceIssueStatus: "todo",
        executionReconciliation: evidence(hold.runId) }).expect(200);
      expect(res.body.issue).toMatchObject({ status: "todo", assigneeAgentId: f.ownerId });
      const [recorded] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.actionId));
      expect(recorded!.evidence.executionReconciliation).toMatchObject({ runId: hold.runId, actionOutcome: "mixed" });
      expect(probe(other.pid!)).toBe(true);
    });

    it("offers the evidence context for a stopped held run (MER-1367 shape)", async () => {
      const f = await seed();
      const gone = await deadPid();
      const hold = await seedSettledHold(f, { processPid: gone, processGroupId: gone,
        processStartedAt: new Date("2026-10-23T14:57:08Z") });
      await request(boardApp()).get(contextUrl(f, hold.actionId)).expect(200);
    });

    it.each(["genuine", "fallback", "unreadable", "orphaned"])("refuses evidence while the held run may still own a process: %s", async mode => {
      const f = await seed();
      let proc: ProcessFields;
      if (mode === "orphaned") {
        const pgid = await spawnOrphanedGroup();
        proc = { processPid: pgid, processGroupId: pgid, processStartedAt: new Date("2026-10-23T14:57:08Z") };
      } else {
        const child = spawnGroupLeader();
        proc = { processPid: child.pid!, processGroupId: child.pid!,
          processStartedAt: mode === "genuine" ? await startedAt(child.pid!)
            : mode === "fallback" ? new Date((await startedAt(child.pid!)).getTime() + 3_000)
            : await recycledStart(child.pid!) };
      }
      const hold = await seedSettledHold(f, proc);
      fault.unreadable = mode === "unreadable";
      const app = boardApp();
      const before = await db.select().from(issueRecoveryActions);
      await request(app).get(contextUrl(f, hold.actionId)).expect(409);
      const res = await request(app).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send({
        actionId: hold.actionId, outcome: "restored", sourceIssueStatus: "todo",
        executionReconciliation: evidence(hold.runId) });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await db.select().from(issueRecoveryActions)).toEqual(before);
      expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!.status).toBe("blocked");
    });

    it("refuses the evidence context while another run's genuine process masks the hold", async () => {
      const f = await seed();
      const hold = await seedSettledHold(f, { processPid: await deadPid() });
      const own = spawnGroupLeader();
      await seedRun(f, f.auditorId, { processPid: own.pid!, processGroupId: own.pid!,
        processStartedAt: await startedAt(own.pid!) }, "issue_reassigned");
      await request(boardApp()).get(contextUrl(f, hold.actionId)).expect(409);
    });
  });
});
