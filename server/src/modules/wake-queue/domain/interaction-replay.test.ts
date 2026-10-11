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
    },
    companionCommentIds: [REVIEW_COMMENT],
    carriedComments: [],
    finishingRunCommentCount: 1,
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
