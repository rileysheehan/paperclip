import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  decideInteractionReplay,
  interactionWakeCarriedCommentIds,
  type InteractionReplayFacts,
} from "./interaction-replay.js";

const ISSUE = "issue-1";
const OWNER = "owner-agent";
const REVIEWER = "reviewer-agent";
const REVIEW_RUN = "review-run";
const CARD = "card-1";
const REVIEW_COMMENT = "review-comment";
const RESULT = { outcome: "rejected", reason: "Two probes fail at head abc.", version: 1 };
const PR_AT = (revisionId: string) => ({ type: "custom", key: "pr-181", label: "PR 181", revisionId });
const DOC = "doc-plan";
const REV_OLD = "11111111-1111-4111-8111-111111111111";
const REV_NEW = "22222222-2222-4222-8222-222222222222";

function facts(): InteractionReplayFacts {
  const message = { text: RESULT.reason, source: "interaction_rejection", sessionId: CARD };
  return {
    candidate: {
      agentId: OWNER,
      requestedByActorType: "agent",
      requestedByActorId: REVIEWER,
      payload: {
        issueId: ISSUE, interactionId: CARD, interactionKind: "request_confirmation", interactionStatus: "rejected",
        sourceCommentId: null, sourceRunId: "owner-earlier-run", paperclipAgentMessage: message, mutation: "interaction",
        _paperclipWakeContext: {},
      },
      deferredContextSeed: {
        source: "issue.interaction.reject", taskId: ISSUE, issueId: ISSUE, taskKey: ISSUE, projectId: "p",
        wakeReason: "issue_commented", wakeSource: "automation", wakeTriggerDetail: "system",
        sourceRunId: "owner-earlier-run", interactionId: CARD, interactionKind: "request_confirmation",
        interactionStatus: "rejected", sourceCommentId: null, paperclipAgentMessage: message,
      },
      queuedCommentIds: [],
      deferredCommentIds: [],
    },
    finishingRun: {
      id: "owner-run", agentId: OWNER, status: "succeeded", errorCode: null,
      contextSnapshot: {
        issueId: ISSUE, commentId: REVIEW_COMMENT, wakeCommentIds: [REVIEW_COMMENT],
        executionContinuation: {
          originCommentIds: [REVIEW_COMMENT],
          interactionOutcomes: [
            { id: "older-card", kind: "request_confirmation", status: "accepted", result: { outcome: "accepted" } },
            { id: CARD, kind: "request_confirmation", status: "rejected", result: { version: 1, reason: RESULT.reason, outcome: "rejected" } },
          ],
          messages: [{ id: "older", updatedAt: "2026-10-10T18:00:00.000Z", deleted: false },
            { id: REVIEW_COMMENT, updatedAt: "2026-10-10T18:00:01.458Z", deleted: false }],
        },
      },
    },
    issue: { id: ISSUE, status: "in_review", assigneeAgentId: OWNER, assigneeUserId: null },
    interaction: {
      id: CARD, issueId: ISSUE, kind: "request_confirmation", status: "rejected", result: RESULT,
      resolvedByAgentId: REVIEWER, resolvedByUserId: null, resolvedByRunId: REVIEW_RUN,
      resolvedAt: "2026-10-10T18:00:01.630Z",
      // A review card addressed to the reviewer, naming one exact revision of PR 181.
      addresseeAgentId: REVIEWER, target: PR_AT("abc"),
    },
    companionCommentIds: [REVIEW_COMMENT],
    carriedComments: [],
    finishingRunCommentCount: 1,
    // The owner's run applied the verdict at its scope: a new revision of PR 181, back to the same reviewer.
    finishingRunGates: [{
      id: "next-card", kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee",
      createdByAgentId: OWNER, addresseeAgentId: REVIEWER, target: PR_AT("def"),
      createdAt: "2026-10-10T18:08:51.888Z",
    }],
    targetRevisions: [],
  };
}

function keepReason(mutate: (f: InteractionReplayFacts) => void) {
  const f = facts();
  mutate(f);
  const decision = decideInteractionReplay(f);
  return decision.kind === "keep" ? decision.reason : "suppress";
}

describe("decideInteractionReplay (MER-646)", () => {
  it("suppresses a reviewer's resolution already applied by the run its review comment woke", () => {
    expect(decideInteractionReplay(facts())).toEqual({ kind: "suppress", interactionId: CARD, appliedByRunId: "owner-run" });
  });

  it("compares results independent of key order only", () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe(canonicalJson({ a: [1, { c: 3, d: 2 }], b: 1 }));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: "1" }));
  });

  it.each<[string, (f: InteractionReplayFacts) => void, string]>([
    ["a comment wake", (f) => { f.candidate.payload.mutation = "comment"; }, "not_interaction_wake"],
    ["a blocker/human-work wake", (f) => { f.candidate.deferredContextSeed.source = "issue.blockers_resolved"; }, "not_interaction_wake"],
    ["a plan-bound confirmation", (f) => { f.candidate.payload.planReviewInteraction = {}; }, "unrecognized_wake_context"],
    ["an accepted plan's fresh session", (f) => { f.candidate.deferredContextSeed.forceFreshSession = true; }, "unrecognized_wake_context"],
    ["an external chat binding", (f) => { f.candidate.payload.externalChatContinuation = true; }, "unrecognized_wake_context"],
    ["a failed chat retry", (f) => { f.candidate.authorizedFailedChatRetry = true; }, "unrecognized_wake_context"],
    ["review path recovery", (f) => { f.candidate.deferredContextSeed.reviewPathLost = true; }, "unrecognized_wake_context"],
    ["a missing interaction", (f) => { f.interaction = null; }, "interaction_missing"],
    ["another issue's interaction", (f) => { f.interaction!.issueId = "other"; }, "interaction_missing"],
    ["a changed status", (f) => { f.interaction!.status = "accepted"; }, "interaction_changed"],
    ["a person's decision", (f) => { f.interaction!.resolvedByUserId = "riley"; f.interaction!.resolvedByAgentId = null; }, "not_agent_resolved"],
    ["a decision recorded for both", (f) => { f.interaction!.resolvedByUserId = "riley"; }, "not_agent_resolved"],
    ["no resolving run", (f) => { f.interaction!.resolvedByRunId = null; }, "not_agent_resolved"],
    ["a wake requested by someone else", (f) => { f.candidate.requestedByActorId = "other"; }, "requester_not_resolver"],
    ["a different rejection text", (f) => {
      f.candidate.payload.paperclipAgentMessage = { text: "other", source: "interaction_rejection", sessionId: CARD };
    }, "agent_message_differs"],
    ["a reassigned issue", (f) => { f.issue.assigneeAgentId = "new-owner"; }, "not_same_owner"],
    ["a user-assigned issue", (f) => { f.issue.assigneeUserId = "riley"; }, "not_same_owner"],
    ["another agent's finishing run", (f) => { f.finishingRun.agentId = "other"; }, "not_same_owner"],
    ["a closed issue", (f) => { f.issue.status = "done"; }, "terminal_issue"],
    ["a failed finishing run", (f) => { f.finishingRun.status = "failed"; }, "finishing_run_not_succeeded"],
    ["a finishing run with an error code", (f) => { f.finishingRun.errorCode = "process_lost"; }, "finishing_run_not_succeeded"],
    ["a finishing run on another issue", (f) => { f.finishingRun.contextSnapshot.issueId = "other"; }, "finishing_run_other_issue"],
    ["a finishing run that wrote nothing", (f) => { f.finishingRunCommentCount = 0; }, "finishing_run_did_not_act"],
    ["an outcome never delivered", (f) => {
      (f.finishingRun.contextSnapshot.executionContinuation as { interactionOutcomes: unknown[] }).interactionOutcomes = [];
    }, "outcome_not_delivered"],
    ["a result changed since delivery", (f) => { f.interaction!.result = { ...RESULT, reason: "Two probes fail at head abc. Also X." };
      f.candidate.payload.paperclipAgentMessage = { text: "Two probes fail at head abc. Also X.", source: "interaction_rejection", sessionId: CARD };
      f.candidate.deferredContextSeed.paperclipAgentMessage = f.candidate.payload.paperclipAgentMessage; }, "outcome_not_delivered"],
    ["a run woken by something else", (f) => {
      f.finishingRun.contextSnapshot = { ...f.finishingRun.contextSnapshot, commentId: "x", wakeCommentIds: ["x"],
        executionContinuation: { ...(f.finishingRun.contextSnapshot.executionContinuation as object), originCommentIds: ["x"] } };
    }, "not_triggered_by_companion"],
    // Revision 2: inherited continuation origins are provenance, not this run's trigger.
    ["a run woken by another comment that only inherited the review comment as an origin", (f) => {
      f.finishingRun.contextSnapshot = { ...f.finishingRun.contextSnapshot, commentId: "x", wakeCommentId: "x", wakeCommentIds: ["x"] };
    }, "not_triggered_by_companion"],
    ["a run whose direct selectors name another comment but whose list still holds the review comment", (f) => {
      f.finishingRun.contextSnapshot = { ...f.finishingRun.contextSnapshot, commentId: "x", wakeCommentId: "x",
        wakeCommentIds: ["x", REVIEW_COMMENT] };
    }, "not_triggered_by_companion"],
    ["a run whose two direct selectors disagree", (f) => {
      f.finishingRun.contextSnapshot = { ...f.finishingRun.contextSnapshot, wakeCommentId: "x" };
    }, "not_triggered_by_companion"],
    ["a run whose direct selectors disagree although its list holds both", (f) => {
      f.finishingRun.contextSnapshot = { ...f.finishingRun.contextSnapshot, wakeCommentId: "x", wakeCommentIds: ["x", REVIEW_COMMENT] };
    }, "not_triggered_by_companion"],
    ["a run whose wake list omits its direct comment", (f) => {
      f.finishingRun.contextSnapshot = { ...f.finishingRun.contextSnapshot, wakeCommentIds: ["x"] };
    }, "not_triggered_by_companion"],
    ["a run with no direct comment at all", (f) => {
      const { commentId: _c, ...rest } = f.finishingRun.contextSnapshot;
      f.finishingRun.contextSnapshot = { ...rest, wakeCommentIds: [REVIEW_COMMENT] };
    }, "not_triggered_by_companion"],
    // Revision 2: a successful comment is not application; only a newer pending gate of the owner's is.
    ["a progress-only comment with no new gate", (f) => { f.finishingRunGates = []; }, "outcome_not_applied"],
    ["a run that left the issue blocked", (f) => { f.issue.status = "blocked"; }, "outcome_not_applied"],
    ["a run that left the issue in progress", (f) => { f.issue.status = "in_progress"; }, "outcome_not_applied"],
    ["a run that left the issue todo", (f) => { f.issue.status = "todo"; }, "outcome_not_applied"],
    ["a new gate already answered", (f) => { f.finishingRunGates[0].status = "accepted"; }, "outcome_not_applied"],
    ["a new gate withdrawn", (f) => { f.finishingRunGates[0].status = "withdrawn"; }, "outcome_not_applied"],
    ["a new gate that wakes only on accept", (f) => { f.finishingRunGates[0].continuationPolicy = "wake_assignee_on_accept"; }, "outcome_not_applied"],
    ["a new gate that wakes no one", (f) => { f.finishingRunGates[0].continuationPolicy = "none"; }, "outcome_not_applied"],
    ["a gate opened before the resolution", (f) => { f.finishingRunGates[0].createdAt = "2026-10-10T18:00:01.000Z"; }, "outcome_not_applied"],
    ["a gate opened at the resolution instant", (f) => { f.finishingRunGates[0].createdAt = f.interaction!.resolvedAt!; }, "outcome_not_applied"],
    ["a gate opened by another agent", (f) => { f.finishingRunGates[0].createdByAgentId = REVIEWER; }, "outcome_not_applied"],
    ["a gate with no creating agent", (f) => { f.finishingRunGates[0].createdByAgentId = null; }, "outcome_not_applied"],
    ["the resolved card itself as the gate", (f) => { f.finishingRunGates[0].id = CARD; }, "outcome_not_applied"],
    ["an unreadable gate time", (f) => { f.finishingRunGates[0].createdAt = "later"; }, "outcome_not_applied"],
    ["no recorded resolution time", (f) => { f.interaction!.resolvedAt = null; }, "outcome_not_applied"],
    ["an unreadable resolution time", (f) => { f.interaction!.resolvedAt = "soon"; }, "outcome_not_applied"],
    // Revision 3 (Vasco's re-review): a newer pending gate is not proof; only a new revision of the same target,
    // back to the same reviewer, is.
    ["an unrelated question opened after a progress-only run (Vasco's typography control)", (f) => {
      f.finishingRunGates[0] = { ...f.finishingRunGates[0], kind: "ask_user_questions", target: null };
    }, "outcome_not_applied"],
    ["an unrelated confirmation on another target", (f) => {
      f.finishingRunGates[0].target = { type: "custom", key: "typography", revisionId: "v1" };
    }, "outcome_not_applied"],
    ["a gate with no target", (f) => { f.finishingRunGates[0].target = null; }, "outcome_not_applied"],
    ["a gate naming the same target with no revision", (f) => {
      f.finishingRunGates[0].target = { type: "custom", key: "pr-181" };
    }, "outcome_not_applied"],
    ["the same revision put up again", (f) => { f.finishingRunGates[0].target = PR_AT("abc"); }, "outcome_not_applied"],
    ["the same key as another target type", (f) => {
      f.finishingRunGates[0].target = { type: "issue_document", key: "pr-181", revisionId: REV_NEW };
    }, "outcome_not_applied"],
    ["a new revision sent to someone else (the next stage, not the re-review)", (f) => {
      f.finishingRunGates[0].addresseeAgentId = null;
    }, "outcome_not_applied"],
    ["a new revision sent to another agent", (f) => { f.finishingRunGates[0].addresseeAgentId = "third-agent"; }, "outcome_not_applied"],
    ["a new revision on a question card", (f) => { f.finishingRunGates[0].kind = "ask_user_questions"; }, "outcome_not_applied"],
    ["a malformed gate target", (f) => { f.finishingRunGates[0].target = "pr-181@def"; }, "outcome_not_applied"],
    ["an accepted verdict (no structural proof that acceptance was acted on)", (f) => {
      f.interaction!.status = "accepted"; f.interaction!.result = { outcome: "accepted", version: 1 };
      f.candidate.payload.interactionStatus = "accepted"; f.candidate.deferredContextSeed.interactionStatus = "accepted";
      f.candidate.deferredContextSeed.source = "issue.interaction.accept";
      delete f.candidate.payload.paperclipAgentMessage; delete f.candidate.deferredContextSeed.paperclipAgentMessage;
      const env = f.finishingRun.contextSnapshot.executionContinuation as { interactionOutcomes: Array<Record<string, unknown>> };
      env.interactionOutcomes[1] = { id: CARD, kind: "request_confirmation", status: "accepted", result: { outcome: "accepted", version: 1 } };
    }, "outcome_application_unprovable"],
    ["an answered question", (f) => {
      const result = { answers: [{ questionId: "q", optionIds: ["a"] }] };
      f.interaction!.kind = "ask_user_questions"; f.interaction!.status = "answered"; f.interaction!.result = result;
      f.candidate.payload.interactionKind = "ask_user_questions"; f.candidate.payload.interactionStatus = "answered";
      f.candidate.deferredContextSeed.interactionKind = "ask_user_questions"; f.candidate.deferredContextSeed.interactionStatus = "answered";
      f.candidate.deferredContextSeed.source = "issue.interaction.respond";
      delete f.candidate.payload.paperclipAgentMessage; delete f.candidate.deferredContextSeed.paperclipAgentMessage;
      const env = f.finishingRun.contextSnapshot.executionContinuation as { interactionOutcomes: Array<Record<string, unknown>> };
      env.interactionOutcomes[1] = { id: CARD, kind: "ask_user_questions", status: "answered", result };
    }, "outcome_application_unprovable"],
    ["a rejected task suggestion (not a review card), even with a revisioned target", (f) => {
      f.interaction!.kind = "suggest_tasks"; f.candidate.payload.interactionKind = "suggest_tasks";
      f.candidate.deferredContextSeed.interactionKind = "suggest_tasks";
      const env = f.finishingRun.contextSnapshot.executionContinuation as { interactionOutcomes: Array<Record<string, unknown>> };
      env.interactionOutcomes[1] = { ...env.interactionOutcomes[1], kind: "suggest_tasks" };
    }, "outcome_application_unprovable"],
    ["a rejected card that named no revision", (f) => { f.interaction!.target = { type: "custom", key: "pr-181" }; }, "outcome_application_unprovable"],
    ["a rejected card with no target", (f) => { f.interaction!.target = null; }, "outcome_application_unprovable"],
    ["a rejected card addressed to no one", (f) => { f.interaction!.addresseeAgentId = null; }, "outcome_application_unprovable"],
    ["a rejected card addressed to someone other than its resolver", (f) => { f.interaction!.addresseeAgentId = "third-agent"; }, "outcome_application_unprovable"],
    ["a fresh comment coalesced into the wake", (f) => {
      f.candidate.payload.wakeCommentIds = ["fresh"]; f.carriedComments = [{ id: "fresh", updatedAt: "t", deleted: false }];
    }, "carried_comment_not_delivered"],
    ["a delivered comment edited since", (f) => {
      f.candidate.deferredContextSeed.wakeCommentIds = ["older"];
      f.carriedComments = [{ id: "older", updatedAt: "2026-10-11T00:00:00.000Z", deleted: false }];
    }, "carried_comment_not_delivered"],
    ["a delivered comment deleted since", (f) => {
      f.candidate.deferredContextSeed.wakeCommentIds = ["older"];
      f.carriedComments = [{ id: "older", updatedAt: "2026-10-10T18:00:00.000Z", deleted: true }];
    }, "carried_comment_not_delivered"],
    ["a carried comment that no longer exists", (f) => { f.candidate.deferredCommentIds = ["gone"]; }, "carried_comment_not_delivered"],
  ])("keeps %s", (_name, mutate, reason) => {
    expect(keepReason(mutate)).toBe(reason);
  });

  it("suppresses when one of several gates the run opened is a qualifying pending gate", () => {
    const f = facts();
    f.finishingRunGates = [
      { id: "answered", kind: "request_confirmation", status: "accepted", continuationPolicy: "wake_assignee",
        createdByAgentId: OWNER, addresseeAgentId: REVIEWER, target: PR_AT("def"), createdAt: "2026-10-10T18:05:00.000Z" },
      { id: "typography", kind: "ask_user_questions", status: "pending", continuationPolicy: "wake_assignee",
        createdByAgentId: OWNER, addresseeAgentId: null, target: null, createdAt: "2026-10-10T18:06:00.000Z" },
      ...f.finishingRunGates,
    ];
    expect(decideInteractionReplay(f).kind).toBe("suppress");
  });

  describe("issue-document targets", () => {
    const docFacts = () => {
      const f = facts();
      f.interaction!.target = { type: "issue_document", key: "plan", issueId: ISSUE, documentId: DOC, revisionId: REV_OLD };
      f.finishingRunGates[0].target = { type: "issue_document", key: "plan", issueId: ISSUE, documentId: DOC, revisionId: REV_NEW };
      f.targetRevisions = [
        { revisionId: REV_OLD, documentId: DOC, issueId: ISSUE, key: "plan", createdAt: "2026-10-10T17:00:00.000Z" },
        { revisionId: REV_NEW, documentId: DOC, issueId: ISSUE, key: "plan", createdAt: "2026-10-10T18:05:00.000Z" },
      ];
      return f;
    };
    const docKeep = (mutate: (f: InteractionReplayFacts) => void) => {
      const f = docFacts();
      mutate(f);
      const d = decideInteractionReplay(f);
      return d.kind === "keep" ? d.reason : "suppress";
    };

    it("suppresses a new stored revision of the same issue document, back to the same reviewer", () => {
      expect(decideInteractionReplay(docFacts()).kind).toBe("suppress");
      expect(docKeep((f) => { delete (f.finishingRunGates[0].target as Record<string, unknown>).documentId; })).toBe("suppress");
    });

    it.each<[string, (f: InteractionReplayFacts) => void]>([
      ["the new revision is not stored", (f) => { f.targetRevisions = f.targetRevisions.slice(0, 1); }],
      ["the rejected revision is not stored", (f) => { f.targetRevisions = f.targetRevisions.slice(1); }],
      ["the new revision belongs to another document", (f) => { f.targetRevisions[1].documentId = "doc-other"; }],
      ["the new revision belongs to another key", (f) => { f.targetRevisions[1].key = "notes"; }],
      ["the new revision belongs to another issue", (f) => { f.targetRevisions[1].issueId = "issue-2"; }],
      ["the new revision predates the resolution", (f) => { f.targetRevisions[1].createdAt = "2026-10-10T17:30:00.000Z"; }],
      ["the new revision has an unreadable time", (f) => { f.targetRevisions[1].createdAt = "later"; }],
      ["the gate names another issue", (f) => { (f.finishingRunGates[0].target as Record<string, unknown>).issueId = "issue-2"; }],
      ["the gate names another document id", (f) => { (f.finishingRunGates[0].target as Record<string, unknown>).documentId = "doc-other"; }],
      ["the rejected card names another document id than its stored revision", (f) => {
        (f.interaction!.target as Record<string, unknown>).documentId = "doc-other";
        delete (f.finishingRunGates[0].target as Record<string, unknown>).documentId;
      }],
    ])("keeps when %s", (_name, mutate) => {
      expect(docKeep(mutate)).toBe("outcome_not_applied");
    });
  });

  it("does not read inherited origins at all: a direct trigger suppresses even when origins name something else", () => {
    const f = facts();
    (f.finishingRun.contextSnapshot.executionContinuation as { originCommentIds: string[] }).originCommentIds = ["older"];
    expect(decideInteractionReplay(f).kind).toBe("suppress");
  });

  it("still suppresses when the wake carries only comments the run already received unchanged", () => {
    const f = facts();
    f.candidate.deferredContextSeed.wakeCommentIds = ["older"];
    f.carriedComments = [{ id: "older", updatedAt: "2026-10-10T18:00:00.000Z", deleted: false }];
    expect(decideInteractionReplay(f).kind).toBe("suppress");
  });

  it("collects every carried comment id once", () => {
    const f = facts();
    f.candidate.queuedCommentIds = ["q"];
    f.candidate.deferredCommentIds = ["d", "q"];
    f.candidate.payload.commentId = "p";
    f.candidate.payload.wakeCommentIds = ["w", "p"];
    f.candidate.deferredContextSeed.wakeCommentId = "s";
    expect(interactionWakeCarriedCommentIds(f.candidate).sort()).toEqual(["d", "p", "q", "s", "w"]);
  });
});
