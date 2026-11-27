// MER-317: an agent may not write itself into, or take over, an execution stage. Harness from Vasco's MER-316 probe.
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdForUpdate: vi.fn(),
  findOpenAncestorCreatedByAgent: vi.fn(async () => null),
  assertCheckoutOwner: vi.fn(),
  update: vi.fn(),
  createChild: vi.fn(),
  addComment: vi.fn(),
  findMentionedAgents: vi.fn(),
  getRelationSummaries: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  triggerIssueMonitor: vi.fn(async () => ({ outcome: "triggered" as const })),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async () => null),
  getActiveRunForAgent: vi.fn(async () => null),
  cancelRun: vi.fn(async () => null),
  // 1120's assignment handoff reads the outgoing assignee's queued run (MER-2653).
  getQueuedAssignmentRunForIssue: vi.fn(async () => null),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(async () => false),
  decide: vi.fn(),
  hasPermission: vi.fn(async () => false),
}));
const mockDbSelectWhere = vi.hoisted(() => vi.fn(() => ({
  for: () => ({
    then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve([{
        id: "55555555-5555-4555-8555-555555555555",
        companyId: "company-1",
        agentId: "33333333-3333-4333-8333-333333333333",
        contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        permissions: null,
      }]).then(onFulfilled, onRejected),
  }),
  then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve([{
      id: "55555555-5555-4555-8555-555555555555",
      companyId: "company-1",
      agentId: "33333333-3333-4333-8333-333333333333",
      contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      permissions: null,
    }]).then(onFulfilled, onRejected),
})));
const mockDbSelectFrom = vi.hoisted(() => vi.fn(() => ({ where: mockDbSelectWhere })));
const mockDbSelect = vi.hoisted(() => vi.fn(() => ({ from: mockDbSelectFrom })));
const mockDbInsert = vi.hoisted(() => vi.fn(() => ({ values: vi.fn(async () => undefined) })));
const mockDb = vi.hoisted(() => ({
  select: mockDbSelect,
  insert: mockDbInsert,
  transaction: vi.fn(async (callback: (tx: { select: typeof mockDbSelect; insert: typeof mockDbInsert }) => Promise<unknown>) =>
    callback({ select: mockDbSelect, insert: mockDbInsert })),
}));

// The run row the mocked database returns belongs to whichever agent sends the request.
const runAgent = vi.hoisted(() => ({ id: "33333333-3333-4333-8333-333333333333" }));
const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));
const mockIssueThreadInteractionService = vi.hoisted(() => ({
  expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
  listForIssue: vi.fn(async () => []),
  expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
}));
const mockIssueApprovalService = vi.hoisted(() => ({
  listApprovalsForIssue: vi.fn(async () => []),
}));
const mockRunnerGoalService = vi.hoisted(() => ({
  projection: vi.fn(async () => null),
  act: vi.fn(),
}));

function registerModuleMocks() {
  // 1120 runs upstream's agent-interaction gate in this route; it is not what this file tests (MER-2653).
  vi.doMock("../services/agent-interaction-policy.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../services/agent-interaction-policy.js")>()),
    assertAgentInteraction: vi.fn(async () => undefined),
  }));
  vi.doMock("../services/queued-interaction-response.js", () => ({
    hasQueuedInteractionResponse: vi.fn(async () => false),
  }));
  vi.doMock("../services/runner-goals.js", () => ({
    runnerGoalService: () => mockRunnerGoalService,
    RunnerGoalActionError: class RunnerGoalActionError extends Error {},
    RunnerGoalConflictError: class RunnerGoalConflictError extends Error {},
  }));

  vi.doMock("../services/index.js", () => ({
    companyService: () => ({
      getById: vi.fn(async () => ({ id: "company-1" })),
    }),
    accessService: () => mockAccessService,
    agentService: () => ({
      getById: vi.fn(async (agentId: string) => ({
        id: agentId,
        companyId: "company-1",
        permissions: null,
      })),
      resolveByReference: vi.fn(async (_companyId: string, reference: string) => ({
        ambiguous: false,
        agent: {
          id: reference,
          companyId: "company-1",
          status: "idle",
          orgChainHealth: { status: "healthy" },
        },
      })),
    }),
    companySkillService: () => ({
      completeTestRunForIssue: vi.fn(async () => null),
    }),
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    documentService: () => ({}),
    executionWorkspaceService: () => ({}),
    feedbackService: () => ({
      listIssueVotesForUser: vi.fn(async () => []),
      saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
    }),
    goalService: () => ({}),
    heartbeatService: () => mockHeartbeatService,
    environmentService: () => ({
      getById: vi.fn(async () => null),
    }),
    instanceSettingsService: () => ({
      get: vi.fn(async () => ({
        id: "instance-settings-1",
        general: {
          censorUsernameInLogs: false,
          feedbackDataSharingPreference: "prompt",
        },
      })),
      listCompanyIds: vi.fn(async () => ["company-1"]),
    }),
    issueApprovalService: () => mockIssueApprovalService,
    issueReferenceService: () => ({
      deleteDocumentSource: async () => undefined,
      diffIssueReferenceSummary: () => ({
        addedReferencedIssues: [],
        removedReferencedIssues: [],
        currentReferencedIssues: [],
      }),
      emptySummary: () => ({ outbound: [], inbound: [] }),
      listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
      syncComment: async () => undefined,
      syncDocument: async () => undefined,
      syncIssue: async () => undefined,
    }),
    issueRecoveryActionService: () => ({
      getActiveForIssue: vi.fn(async () => null),
      listActiveForIssues: vi.fn(async () => new Map()),
    }),
    issueService: () => mockIssueService,
    issueThreadInteractionService: () => mockIssueThreadInteractionService,
    logActivity: mockLogActivity,
    projectService: () => ({}),
    routineService: () => ({
      syncRunStatusForIssue: vi.fn(async () => undefined),
    }),
    workProductService: () => ({}),
  }));
}

type TestActor =
  | {
      type: "board";
      userId: string;
      companyIds: string[];
      source: "local_implicit";
      isInstanceAdmin: boolean;
    }
  | {
      type: "agent";
      agentId: string;
      companyId: string;
      runId: string | null;
    };

async function createApp(actor?: TestActor) {
  const [{ errorHandler }, { issueRoutes }] = await Promise.all([
    import("../middleware/index.js"),
    import("../routes/issues.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor ?? {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", issueRoutes(mockDb as any, {} as any));
  app.use(errorHandler);
  return app;
}

describe("execution stage self-participation (MER-317)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockIssueService.assertCheckoutOwner.mockResolvedValue({ adoptedFromRunId: null });
    mockIssueService.getByIdForUpdate.mockImplementation(async () => mockIssueService.getById());
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    mockIssueService.getRelationSummaries.mockResolvedValue({ blockedBy: [], blocks: [] });
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueThreadInteractionService.listForIssue.mockResolvedValue([]);
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByComment.mockResolvedValue([]);
    mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([]);
    mockDbSelect.mockImplementation(() => ({ from: mockDbSelectFrom }));
    mockDbSelectFrom.mockImplementation(() => ({ where: mockDbSelectWhere }));
    mockDbSelectWhere.mockImplementation(() => ({
      for: () => ({
        then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve([{
            id: "55555555-5555-4555-8555-555555555555",
            companyId: "company-1",
            agentId: runAgent.id,
            contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
            permissions: null,
          }]).then(onFulfilled, onRejected),
      }),
      then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve([{
          id: "55555555-5555-4555-8555-555555555555",
          companyId: "company-1",
          agentId: runAgent.id,
          contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
          permissions: null,
        }]).then(onFulfilled, onRejected),
    }));
    mockIssueService.createChild.mockResolvedValue({
      issue: {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        companyId: "company-1",
        identifier: "PAP-1002",
        title: "Child issue",
      },
      parentBlockerAdded: false,
    });
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.decide.mockImplementation(async (input: { actor?: { type?: string; source?: string }; action?: string }) => {
      const allowed = input.actor?.type === "board" && input.actor.source === "local_implicit"
        ? true
        : input.actor?.type === "agent" && [
            "company_scope:read",
            "issue:read",
            "issue:mutate",
            "runtime:manage",
          ].includes(input.action ?? "")
          ? true
          : Boolean(await mockAccessService.canUser() || await mockAccessService.hasPermission());
      return {
        allowed,
        action: input.action,
        reason: allowed ? "allow_explicit_grant" : "deny_missing_grant",
        explanation: allowed ? "Allowed by test grant." : `Missing permission: ${input.action ?? "action"}`,
      };
    });
    mockAccessService.hasPermission.mockResolvedValue(false);
  });


  const ISSUE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const STAGE_ID = "11111111-1111-4111-8111-111111111111";
  const REVIEWER = "22222222-2222-4222-8222-222222222222"; // the stage's current participant
  const OTHER = "33333333-3333-4333-8333-333333333333"; // the agent sending the request (not a participant)
  const AUTHOR = "44444444-4444-4444-8444-444444444444"; // returnAssignee, whose work is reviewed
  const THIRD = "66666666-6666-4666-8666-666666666666";
  const RUN_ID = "55555555-5555-4555-8555-555555555555";
  const agentActor = (agentId: string) => ({ type: "agent" as const, agentId, companyId: "company-1", runId: RUN_ID });
  const stagePolicy = (...agentIds: string[]) => ({
    stages: [{ id: STAGE_ID, type: "review", participants: agentIds.map((agentId) => ({ type: "agent", agentId })) }],
  });

  function pendingIssue(participants: string[] = [REVIEWER]) {
    return {
      id: ISSUE_ID, companyId: "company-1", status: "in_review", workMode: "standard", reviewPolicy: "anyone",
      assigneeAgentId: REVIEWER, assigneeUserId: null, createdByUserId: "local-board", identifier: "TEST-1",
      title: "Stage authority", executionPolicy: normalizeIssueExecutionPolicy(stagePolicy(...participants))!,
      executionState: {
        status: "pending", currentStageId: STAGE_ID, currentStageIndex: 0, currentStageType: "review",
        currentParticipant: { type: "agent", agentId: REVIEWER },
        returnAssignee: { type: "agent", agentId: AUTHOR },
        completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
      },
    };
  }

  function idleIssue(executionPolicy: unknown = null) {
    return {
      id: ISSUE_ID, companyId: "company-1", status: "todo", workMode: "standard", reviewPolicy: "anyone",
      assigneeAgentId: AUTHOR, assigneeUserId: null, createdByUserId: "local-board", identifier: "TEST-2",
      title: "Idle work", executionPolicy, executionState: null,
    };
  }

  function serve(issue: Record<string, unknown>) {
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getByIdForUpdate.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue, ...patch, updatedAt: new Date(),
    }));
  }

  async function patchAs(actor: ReturnType<typeof agentActor> | undefined, body: Record<string, unknown>) {
    runAgent.id = actor?.agentId ?? OTHER;
    return request(await createApp(actor)).patch(`/api/issues/${ISSUE_ID}`).send(body);
  }

  it("refuses a non-participant agent replacing a pending stage's participant with itself, and its verdict after", async () => {
    serve(pendingIssue());
    const replace = await patchAs(agentActor(OTHER), { executionPolicy: stagePolicy(OTHER) });
    expect(replace.status).toBe(422);
    expect(replace.body.error).toMatch(/cannot name itself as a participant/);
    expect(mockIssueService.update).not.toHaveBeenCalled();

    const verdict = await patchAs(agentActor(OTHER), { status: "done", comment: "Approved" });
    expect(verdict.status).toBe(422);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("refuses an agent adding itself beside the current participant", async () => {
    serve(pendingIssue());
    const res = await patchAs(agentActor(OTHER), { executionPolicy: stagePolicy(REVIEWER, OTHER) });
    expect(res.status).toBe(422);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("refuses a co-participant removing the current participant so the stage falls to itself", async () => {
    serve(pendingIssue([REVIEWER, OTHER]));
    const res = await patchAs(agentActor(OTHER), { executionPolicy: stagePolicy(OTHER) });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/cannot take over a pending review stage/);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("refuses the two-step path: an agent writing itself into an idle issue's policy", async () => {
    serve(idleIssue());
    const write = await patchAs(agentActor(OTHER), { executionPolicy: { stages: [{ type: "review", participants: [{ type: "agent", agentId: OTHER }] }] } });
    expect(write.status).toBe(422);
    const oneStep = await patchAs(agentActor(OTHER), {
      status: "in_review",
      executionPolicy: { stages: [{ type: "review", participants: [{ type: "agent", agentId: OTHER }] }] },
    });
    expect(oneStep.status).toBe(422);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("still lets an agent route a pending stage to a different agent (unchanged)", async () => {
    serve(pendingIssue());
    const res = await patchAs(agentActor(OTHER), { executionPolicy: stagePolicy(THIRD) });
    expect(res.status).toBe(200);
    expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({
      assigneeAgentId: THIRD,
      executionState: { status: "pending", currentParticipant: { agentId: THIRD } },
    });
  });

  it("still lets the author submit for review with a policy naming someone else (unchanged)", async () => {
    serve(idleIssue());
    const res = await patchAs(agentActor(AUTHOR), {
      status: "in_review",
      executionPolicy: { stages: [{ type: "review", participants: [{ type: "agent", agentId: REVIEWER }] }] },
    });
    expect(res.status).toBe(200);
    expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({
      status: "in_review",
      assigneeAgentId: REVIEWER,
      executionState: { status: "pending", currentParticipant: { agentId: REVIEWER }, returnAssignee: { agentId: AUTHOR } },
    });
  });

  it("still lets the issue's creator name itself in a later stage when it submits (MER-233's live shape, unchanged)", async () => {
    // Marin created MER-233, held it, and sent it to review with [Vasco, then Marin].
    serve({ ...idleIssue(), status: "in_progress", assigneeAgentId: OTHER, createdByAgentId: OTHER });
    const res = await patchAs(agentActor(OTHER), {
      status: "in_review",
      executionPolicy: {
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: REVIEWER }] },
          { type: "review", participants: [{ type: "agent", agentId: OTHER }] },
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(mockIssueService.update.mock.calls[0]?.[1]).toMatchObject({
      status: "in_review",
      assigneeAgentId: REVIEWER,
      executionState: { status: "pending", currentParticipant: { agentId: REVIEWER } },
    });
  });

  it("refuses even the issue's creator taking over a pending stage by replacing its participant", async () => {
    serve({ ...pendingIssue(), createdByUserId: null, createdByAgentId: OTHER });
    const res = await patchAs(agentActor(OTHER), { executionPolicy: stagePolicy(OTHER) });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/cannot take over a pending review stage/);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });

  it("still lets a participant re-send its own unchanged stage, and the board name any agent (unchanged)", async () => {
    serve(pendingIssue());
    const resend = await patchAs(agentActor(REVIEWER), { executionPolicy: stagePolicy(REVIEWER) });
    expect(resend.status).toBe(200);

    serve(pendingIssue());
    const board = await patchAs(undefined, { executionPolicy: stagePolicy(OTHER) });
    expect(board.status).toBe(200);
    expect(mockIssueService.update.mock.calls.at(-1)?.[1]).toMatchObject({
      assigneeAgentId: OTHER,
      executionState: { currentParticipant: { agentId: OTHER } },
    });
  });

  it("keeps the existing refusals: a direct verdict by a non-participant, and removal without assignment permission", async () => {
    serve(pendingIssue());
    const verdict = await patchAs(agentActor(OTHER), { status: "done", comment: "Approved" });
    expect(verdict.status).toBe(422);
    const removal = await patchAs(agentActor(OTHER), { executionPolicy: null });
    expect(removal.status).toBe(403);
    expect(mockIssueService.update).not.toHaveBeenCalled();
  });
});
