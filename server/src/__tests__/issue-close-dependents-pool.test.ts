import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";

// MER-1314 (Mercury, 2026-10-21; upstream paperclipai/paperclip#14196 and
// #16913): closing an issue that blocks more issues than the database pool
// holds made every `issue_blockers_resolved` wake take one pooled connection
// for its transaction and then wait for a second one from the same pool. With
// the pool full of such transactions none could finish, every connection sat
// `idle in transaction`, and `/api/health` stopped answering until the stuck
// backends were ended by hand.
//
// These tests close the blocker through the real PATCH route, so the route's
// own fan-out (one un-awaited `heartbeat.wakeup` per dependent) runs exactly as
// it does live, against a pool that is smaller than the number of dependents.

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres dependent-close pool tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

type Db = ReturnType<typeof createDb>;

const WAKES_DEADLINE_MS = 30_000;
const HEALTH_DEADLINE_MS = 1_000;

function createApp(db: Db, companyId: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }],
      isInstanceAdmin: true,
      source: "local_implicit",
    };
    next();
  });
  app.use("/api", issueRoutes(db, {} as any));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("closing an issue with more dependents than the pool holds", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  // Outside the bounded pool, so the test can watch and recover the database.
  let adminDb!: Db;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-close-pool-");
    adminDb = createDb(tempDb.connectionString, { maxConnections: 2 });
  }, 60_000);

  afterAll(async () => {
    await adminDb?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
  }, 60_000);

  async function idleInTransactionCount() {
    const rows = await adminDb.execute(sql`
      select count(*)::int as count from pg_stat_activity
      where datname = current_database() and state like 'idle in transaction%'
    `);
    return Number((rows as unknown as Array<{ count: number }>)[0]?.count ?? 0);
  }

  async function endStuckTransactions() {
    await adminDb.execute(sql`
      select pg_terminate_backend(pid) from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and state like 'idle in transaction%'
    `);
  }

  async function seed(dependentsPerAgent: number[]) {
    const nonce = randomUUID().slice(0, 8);
    const [company] = await adminDb.insert(companies).values({
      name: `Pool ${nonce}`,
      issuePrefix: `PL${nonce.slice(0, 4).toUpperCase()}`,
      defaultResponsibleUserId: "board-user",
    }).returning();
    const closer = (await adminDb.insert(agents).values({
      companyId: company!.id,
      name: `Closer ${nonce}`,
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }).returning())[0]!;
    const [blocker] = await adminDb.insert(issues).values({
      companyId: company!.id,
      title: "Blocker with many dependents",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: closer.id,
      responsibleUserId: "board-user",
    }).returning();
    const dependentIds: string[] = [];
    for (const [agentIndex, count] of dependentsPerAgent.entries()) {
      const [agent] = await adminDb.insert(agents).values({
        companyId: company!.id,
        name: `Dependent owner ${agentIndex} ${nonce}`,
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      }).returning();
      // Occupy the owner's one run slot, so each wake stays a queued run and
      // the test measures wake admission, not adapter execution.
      await adminDb.insert(heartbeatRuns).values({
        companyId: company!.id,
        agentId: agent!.id,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "running",
        contextSnapshot: { taskKey: `busy-${agentIndex}` },
        startedAt: new Date(),
      });
      for (let index = 0; index < count; index += 1) {
        const [dependent] = await adminDb.insert(issues).values({
          companyId: company!.id,
          title: `Dependent ${agentIndex}.${index}`,
          status: "blocked",
          priority: "medium",
          assigneeAgentId: agent!.id,
          responsibleUserId: "board-user",
        }).returning();
        await adminDb.insert(issueRelations).values({
          companyId: company!.id,
          issueId: blocker!.id,
          relatedIssueId: dependent!.id,
          type: "blocks",
        });
        dependentIds.push(dependent!.id);
      }
    }
    return { companyId: company!.id, blockerId: blocker!.id, dependentIds };
  }

  async function dependencyWakeCount(companyId: string) {
    const rows = await adminDb
      .select({ issueId: sql<string>`${agentWakeupRequests.payload}->>'issueId'` })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.reason, "issue_blockers_resolved"),
      ));
    return new Set(rows.map((row) => row.issueId)).size;
  }

  async function timed<T>(promise: Promise<T>, ms: number): Promise<{ ok: true; value: T; ms: number } | { ok: false; ms: number }> {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); });
    try {
      const winner = await Promise.race([promise, timeout]);
      if (winner === "timeout") return { ok: false, ms: Date.now() - started };
      return { ok: true, value: winner as T, ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
  }

  it.each([
    // Mercury's live shape: pool max 10, MER-1211 blocked 10 + 5 issues.
    { poolSize: 10, dependentsPerAgent: [10, 5] },
    { poolSize: 3, dependentsPerAgent: [5, 4] },
  ])(
    "wakes every dependent and keeps the pool answering (pool $poolSize, dependents $dependentsPerAgent)",
    async ({ poolSize, dependentsPerAgent }) => {
      const db = createDb(tempDb!.connectionString, { maxConnections: poolSize });
      const fixture = await seed(dependentsPerAgent);
      expect(fixture.dependentIds.length).toBeGreaterThan(poolSize);
      let stuck = 0;
      try {
        const app = createApp(db, fixture.companyId);
        const res = await request(app)
          .patch(`/api/issues/${fixture.blockerId}`)
          .send({ status: "done" });
        expect(res.status, JSON.stringify(res.body)).toBe(200);

        // Every dependent gets its wake (the route enqueues them in the background).
        const deadline = Date.now() + WAKES_DEADLINE_MS;
        let woken = 0;
        while (Date.now() < deadline) {
          woken = await dependencyWakeCount(fixture.companyId);
          if (woken === fixture.dependentIds.length) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        stuck = await idleInTransactionCount();
        expect(
          { woken, stuck },
          `${woken}/${fixture.dependentIds.length} dependents woken; ${stuck} connection(s) idle in transaction (pool ${poolSize})`,
        ).toEqual({ woken: fixture.dependentIds.length, stuck: 0 });

        // Stands in for /api/health, which reads through the same pool.
        const health = await timed(db.execute(sql`select 1 as ok`), HEALTH_DEADLINE_MS);
        expect(health.ok, `pool query took ${health.ms}ms`).toBe(true);

        const runs = await adminDb
          .select({ status: heartbeatRuns.status, issueId: sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'` })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, fixture.companyId), eq(heartbeatRuns.status, "queued")));
        expect(new Set(runs.map((run) => run.issueId))).toEqual(new Set(fixture.dependentIds));
      } finally {
        // A failed run leaves transactions waiting on each other: end them the
        // way the live workaround did, then drop the bounded pool.
        if (stuck > 0 || (await idleInTransactionCount()) > 0) await endStuckTransactions();
        await db.$client.end({ timeout: 0 });
      }
    },
    90_000,
  );
});
