import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  costEvents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";

// MER-1478: Paperclip 2026.1023.0 (#10633) checks `project:read` on the
// project an issue is created in or moved to. Task-bridge keys are refused
// `project:read` outright, so every bridge-key create in the key's own lane
// answered 404 "Project not found". A bridge key may now select a project
// named in its own project boundary that its agent could read itself; every
// other actor keeps the plain `project:read` check.

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres task-bridge project selection tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

type Db = ReturnType<typeof createDb>;
type Fixture = Awaited<ReturnType<typeof seedFixture>>;

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", issueRoutes(db, {} as any));
  app.use(errorHandler);
  return app;
}

async function seedFixture(db: Db) {
  const nonce = randomUUID().slice(0, 8);
  const [company] = await db
    .insert(companies)
    .values({
      name: `Bridge ${nonce}`,
      issuePrefix: `TB${nonce.slice(0, 4).toUpperCase()}`,
      defaultResponsibleUserId: "board-user",
    })
    .returning();
  const project = async (name: string, visibility: "open" | "private" = "open") => {
    const [row] = await db
      .insert(projects)
      .values({ companyId: company!.id, name: `${name} ${nonce}`, status: "in_progress", visibility })
      .returning();
    return row!;
  };
  const lane = await project("Lane");
  const shared = await project("Shared");
  const otherLane = await project("Other lane");
  const privateNoMember = await project("Private, no member", "private");
  const privateMember = await project("Private, member", "private");

  const [agent] = await db
    .insert(agents)
    .values({
      companyId: company!.id,
      name: "Bridge Agent",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    })
    .returning();
  const [lowTrust] = await db
    .insert(agents)
    .values({
      companyId: company!.id,
      name: "Low Trust Agent",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {
        trustPreset: LOW_TRUST_REVIEW_PRESET,
        authorizationPolicy: {
          trustBoundary: {
            mode: LOW_TRUST_REVIEW_PRESET,
            companyId: company!.id,
            projectIds: [lane.id],
          },
        },
      },
    })
    .returning();
  await db.insert(projectAccessMembers).values({
    companyId: company!.id,
    projectId: privateMember.id,
    subjectType: "agent",
    subjectId: agent!.id,
  });

  return {
    company: company!,
    agent: agent!,
    lowTrust: lowTrust!,
    projects: { lane, shared, otherLane, privateNoMember, privateMember },
  };
}

function bridgeActor(
  fixture: Fixture,
  projectIds: string[],
  agentId = fixture.agent.id,
): Express.Request["actor"] {
  return {
    type: "agent",
    agentId,
    companyId: fixture.company.id,
    keyId: randomUUID(),
    runId: null,
    source: "agent_key",
    keyScope: { kind: "task_bridge", projectIds },
  };
}

function singularBridgeActor(fixture: Fixture, projectId: string): Express.Request["actor"] {
  return {
    type: "agent",
    agentId: fixture.agent.id,
    companyId: fixture.company.id,
    keyId: randomUUID(),
    runId: null,
    source: "agent_key",
    keyScope: { kind: "task_bridge", projectId },
  };
}

function plainAgentActor(fixture: Fixture, agentId = fixture.agent.id): Express.Request["actor"] {
  return {
    type: "agent",
    agentId,
    companyId: fixture.company.id,
    runId: null,
    source: "agent_jwt",
  };
}

async function issueCount(db: Db, companyId: string) {
  const rows = await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId));
  return rows.length;
}

describeEmbeddedPostgres("task-bridge key project selection (MER-1478)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-task-bridge-project-selection-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.delete(issueComments);
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.update(heartbeatRuns).set({ wakeupRequestId: null });
    await db.update(agentWakeupRequests).set({ runId: null });
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(projectAccessMembers);
    await db.delete(agents);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("lets a bridge key open an issue in its own lane, assigned to its agent", async () => {
    const fixture = await seedFixture(db);
    const actor = bridgeActor(fixture, [fixture.projects.lane.id, fixture.projects.shared.id]);
    const res = await request(createApp(db, actor))
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({
        title: "Own-lane bridge create",
        status: "backlog",
        projectId: fixture.projects.lane.id,
        assigneeAgentId: fixture.agent.id,
      });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      projectId: fixture.projects.lane.id,
      assigneeAgentId: fixture.agent.id,
      originKind: "task_bridge",
      originId: actor.type === "agent" ? actor.keyId : null,
    });
  });

  it("accepts a singular projectId boundary too", async () => {
    const fixture = await seedFixture(db);
    const res = await request(createApp(db, singularBridgeActor(fixture, fixture.projects.lane.id)))
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({ title: "Singular boundary", status: "backlog", projectId: fixture.projects.lane.id });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.projectId).toBe(fixture.projects.lane.id);
  });

  it("refuses a bridge key a project outside its boundary, as not found, creating nothing", async () => {
    const fixture = await seedFixture(db);
    const res = await request(createApp(db, bridgeActor(fixture, [fixture.projects.lane.id])))
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({ title: "Other lane", status: "backlog", projectId: fixture.projects.otherLane.id });

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Project not found");
    expect(await issueCount(db, fixture.company.id)).toBe(0);
  });

  it("refuses a bridge key a private project in its boundary that its agent cannot read", async () => {
    const fixture = await seedFixture(db);
    const actor = bridgeActor(fixture, [fixture.projects.lane.id, fixture.projects.privateNoMember.id]);
    const res = await request(createApp(db, actor))
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({ title: "Private", status: "backlog", projectId: fixture.projects.privateNoMember.id });

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Project not found");
    expect(await issueCount(db, fixture.company.id)).toBe(0);
  });

  it("lets a bridge key use a private project in its boundary when its agent is a member", async () => {
    const fixture = await seedFixture(db);
    const actor = bridgeActor(fixture, [fixture.projects.privateMember.id]);
    const res = await request(createApp(db, actor))
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({ title: "Private member", status: "backlog", projectId: fixture.projects.privateMember.id });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.projectId).toBe(fixture.projects.privateMember.id);
  });

  it("refuses a low-trust agent's bridge key a project its agent's own boundary excludes", async () => {
    const fixture = await seedFixture(db);
    const actor = bridgeActor(
      fixture,
      [fixture.projects.lane.id, fixture.projects.otherLane.id],
      fixture.lowTrust.id,
    );
    const res = await request(createApp(db, actor))
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({ title: "Low-trust key, other lane", status: "backlog", projectId: fixture.projects.otherLane.id });

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(await issueCount(db, fixture.company.id)).toBe(0);
  });

  it("keeps project:read for a plain low-trust agent outside its boundary", async () => {
    const fixture = await seedFixture(db);
    const res = await request(createApp(db, plainAgentActor(fixture, fixture.lowTrust.id)))
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({ title: "Low-trust, other lane", status: "backlog", projectId: fixture.projects.otherLane.id });

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Project not found");
    expect(await issueCount(db, fixture.company.id)).toBe(0);
  });

  it("keeps project:read for a plain agent: any open project, no unreadable private one", async () => {
    const fixture = await seedFixture(db);
    const app = createApp(db, plainAgentActor(fixture));
    const open = await request(app)
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({ title: "Plain agent, other lane", status: "backlog", projectId: fixture.projects.otherLane.id });
    expect(open.status, JSON.stringify(open.body)).toBe(201);

    const hidden = await request(app)
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({ title: "Plain agent, private", status: "backlog", projectId: fixture.projects.privateNoMember.id });
    expect(hidden.status, JSON.stringify(hidden.body)).toBe(404);
    expect(hidden.body.error).toBe("Project not found");
  });

  // Why the update route keeps plain `project:read`: a bridge key carries no
  // heartbeat run, so it cannot move even its own issue. Upstream refuses the
  // move at the project check (404) and, past it, the run-context gate refuses
  // it (403 cross_issue_influence_run_context_required; seen with the create
  // rule applied there too). Either way nothing moves, so the update route is
  // left as upstream wrote it. This pins that the move is still refused.
  it("still refuses a bridge key moving its own issue by PATCH", async () => {
    const fixture = await seedFixture(db);
    const actor = bridgeActor(fixture, [fixture.projects.lane.id, fixture.projects.shared.id]);
    const app = createApp(db, actor);
    const created = await request(app)
      .post(`/api/companies/${fixture.company.id}/issues`)
      .send({
        title: "Bridge issue to move",
        status: "backlog",
        projectId: fixture.projects.lane.id,
        assigneeAgentId: fixture.agent.id,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    for (const projectId of [fixture.projects.shared.id, fixture.projects.otherLane.id]) {
      const move = await request(app).patch(`/api/issues/${created.body.id}`).send({ projectId });
      expect(move.status, JSON.stringify(move.body)).toBe(404);
      expect(move.body.error).toBe("Project not found");
    }
    const [row] = await db.select({ projectId: issues.projectId }).from(issues).where(eq(issues.id, created.body.id));
    expect(row!.projectId).toBe(fixture.projects.lane.id);
  });
});
