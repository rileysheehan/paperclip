import { describe, expect, it } from "vitest";
import {
  decideCompanionCommentReplay,
  type CompanionCommentReplayFacts,
} from "./companion-comment-replay.js";

// MER-1176: the mirror of MER-646. The reviewer resolved the card first, so the owner's resolution run already
// received the review comment; the comment's own wake behind it is a replay. Every case below changes ONE fact of
// the positive shape (copied from the live MER-985 rows) and must keep the wake.

const ISSUE = "issue-1";
const OWNER = "owner-agent";
const REVIEWER = "reviewer-agent";
const REVIEW_RUN = "review-run";
const OWNER_RUN = "owner-run";
const CARD = "card-1";
const COMMENT = "review-comment";
const RESULT = { reason: "Changes requested: four offline negatives still alert.", version: 1, outcome: "rejected" };
const COMMENT_UPDATED = "2026-10-15T14:22:48.354Z";

function facts(change: (f: CompanionCommentReplayFacts) => void = () => {}): CompanionCommentReplayFacts {
  const f: CompanionCommentReplayFacts = {
    candidate: {
      agentId: OWNER,
      requestedByActorType: "agent",
      requestedByActorId: REVIEWER,
      payload: {
        issueId: ISSUE, mutation: "comment", commentId: COMMENT,
        _paperclipWakeContext: {},
      },
      deferredContextSeed: {
        source: "issue.comment", taskId: ISSUE, issueId: ISSUE, taskKey: ISSUE, projectId: "project-1",
        commentId: COMMENT, wakeReason: "issue_commented", wakeSource: "automation",
        wakeCommentId: COMMENT, wakeCommentIds: [COMMENT], wakeTriggerDetail: "system",
      },
      queuedCommentIds: [COMMENT],
      deferredCommentIds: [COMMENT],
      wakeReason: "issue_commented",
      preservesIndependentContinuation: false,
    },
    finishingRun: {
      id: OWNER_RUN,
      agentId: OWNER,
      status: "succeeded",
      errorCode: null,
      startedAt: "2026-10-15T14:23:04.000Z",
      contextSnapshot: {
        issueId: ISSUE, source: "issue.interaction.reject", wakeReason: "issue_commented",
        interactionId: CARD, interactionKind: "request_confirmation", interactionStatus: "rejected",
        executionContinuation: {
          interactionOutcomes: [{ id: CARD, kind: "request_confirmation", status: "rejected", result: { ...RESULT } }],
          messages: [
            { id: "older-comment", updatedAt: "2026-10-15T14:18:52.942Z", deleted: false },
            { id: COMMENT, updatedAt: COMMENT_UPDATED, deleted: false },
          ],
        },
      },
    },
    issue: { id: ISSUE, status: "in_review", assigneeAgentId: OWNER, assigneeUserId: null },
    interaction: {
      id: CARD, issueId: ISSUE, kind: "request_confirmation", status: "rejected", result: { ...RESULT },
      resolvedByAgentId: REVIEWER, resolvedByUserId: null, resolvedByRunId: REVIEW_RUN,
    },
    carriedComments: [{
      id: COMMENT, authorAgentId: REVIEWER, authorUserId: null, createdByRunId: REVIEW_RUN,
      createdAt: COMMENT_UPDATED, updatedAt: COMMENT_UPDATED, deleted: false,
    }],
  };
  // The payload's own context mirrors the seed, as stored.
  f.candidate.payload._paperclipWakeContext = f.candidate.deferredContextSeed;
  change(f);
  return f;
}

const seed = (f: CompanionCommentReplayFacts) => f.candidate.deferredContextSeed;
const ctx = (f: CompanionCommentReplayFacts) => f.finishingRun.contextSnapshot;
const envelope = (f: CompanionCommentReplayFacts) => ctx(f).executionContinuation as {
  interactionOutcomes: Array<Record<string, unknown>>; messages: Array<Record<string, unknown>>;
};

describe("decideCompanionCommentReplay (MER-1176)", () => {
  it("suppresses the comment wake when its only comment was the resolving run's and was delivered unchanged", () => {
    expect(decideCompanionCommentReplay(facts())).toEqual({
      kind: "suppress", interactionId: CARD, commentIds: [COMMENT], deliveredToRunId: OWNER_RUN,
    });
  });

  it("suppresses for an accepted card too (MER-985's tenth pair)", () => {
    const decision = decideCompanionCommentReplay(facts((f) => {
      f.interaction!.status = "accepted";
      f.interaction!.result = { version: 1, outcome: "accepted" };
      ctx(f).interactionStatus = "accepted";
      ctx(f).source = "issue.interaction.accept";
      envelope(f).interactionOutcomes[0] = { id: CARD, kind: "request_confirmation", status: "accepted", result: { version: 1, outcome: "accepted" } };
    }));
    expect(decision.kind).toBe("suppress");
  });

  it("compares the delivered outcome by value, not key order", () => {
    const decision = decideCompanionCommentReplay(facts((f) => {
      envelope(f).interactionOutcomes[0].result = { outcome: "rejected", version: 1, reason: RESULT.reason };
    }));
    expect(decision.kind).toBe("suppress");
  });

  const keeps: Array<[string, (f: CompanionCommentReplayFacts) => void, string]> = [
    // The wake itself.
    ["an interaction wake (MER-646's rule owns it)", (f) => { f.candidate.payload.mutation = "interaction"; }, "not_comment_wake"],
    ["a mention wake", (f) => { seed(f).wakeReason = "issue_comment_mentioned"; f.candidate.wakeReason = "issue_comment_mentioned"; }, "not_comment_wake"],
    ["a seed from another source", (f) => { seed(f).source = "issue.interaction.reject"; }, "not_comment_wake"],
    ["a recovery merged into the wake", (f) => { seed(f).retryReason = "execution_review_participant_recovery"; }, "unrecognized_wake_context"],
    ["a resume intent", (f) => { f.candidate.payload.resumeIntent = true; }, "unrecognized_wake_context"],
    ["an independent continuation", (f) => { f.candidate.preservesIndependentContinuation = true; }, "unrecognized_wake_context"],
    ["an authorized failed-chat retry", (f) => { f.candidate.authorizedFailedChatRetry = true; }, "unrecognized_wake_context"],
    ["no comment ids at all", (f) => {
      f.candidate.queuedCommentIds = []; f.candidate.deferredCommentIds = [];
      delete f.candidate.payload.commentId; delete seed(f).commentId; delete seed(f).wakeCommentId; seed(f).wakeCommentIds = [];
    }, "no_carried_comments"],
    // Owner and issue.
    ["another agent's wake", (f) => { f.candidate.agentId = "someone-else"; }, "not_same_owner"],
    ["an issue reassigned since", (f) => { f.issue.assigneeAgentId = "someone-else"; }, "not_same_owner"],
    ["an issue assigned to a person", (f) => { f.issue.assigneeUserId = "riley"; }, "not_same_owner"],
    ["a done issue", (f) => { f.issue.status = "done"; }, "terminal_issue"],
    ["a cancelled issue", (f) => { f.issue.status = "cancelled"; }, "terminal_issue"],
    // The finishing run.
    ["a failed finishing run", (f) => { f.finishingRun.status = "failed"; }, "finishing_run_not_succeeded"],
    ["a succeeded run with an error code", (f) => { f.finishingRun.errorCode = "process_lost"; }, "finishing_run_not_succeeded"],
    ["a run on another issue", (f) => { ctx(f).issueId = "issue-2"; }, "finishing_run_other_issue"],
    ["a run woken by another comment", (f) => { ctx(f).source = "issue.comment"; }, "finishing_run_not_interaction_wake"],
    ["a run naming no interaction", (f) => { delete ctx(f).interactionId; }, "finishing_run_not_interaction_wake"],
    // The interaction.
    ["a missing interaction", (f) => { f.interaction = null; }, "interaction_missing"],
    ["another interaction than the run's", (f) => { f.interaction!.id = "card-2"; }, "interaction_missing"],
    ["an interaction on another issue", (f) => { f.interaction!.issueId = "issue-2"; }, "interaction_missing"],
    ["a card still pending (unresolved result)", (f) => { f.interaction!.status = "pending"; ctx(f).interactionStatus = "pending"; }, "interaction_changed"],
    ["a card re-resolved since the run", (f) => { f.interaction!.status = "accepted"; }, "interaction_changed"],
    ["a different interaction kind", (f) => { f.interaction!.kind = "ask_user_questions"; }, "interaction_changed"],
    ["a card a person resolved (approval or deadline)", (f) => { f.interaction!.resolvedByUserId = "riley"; f.interaction!.resolvedByAgentId = null; }, "not_agent_resolved"],
    ["a card resolved for a person through an agent's run", (f) => { f.interaction!.resolvedByUserId = "riley"; }, "not_agent_resolved"],
    ["a resolution with no resolving run", (f) => { f.interaction!.resolvedByRunId = null; }, "not_agent_resolved"],
    ["a comment wake requested by a person", (f) => { f.candidate.requestedByActorType = "user"; f.candidate.requestedByActorId = "riley"; }, "requester_not_resolver"],
    ["a comment wake requested by another agent", (f) => { f.candidate.requestedByActorId = "third-agent"; }, "requester_not_resolver"],
    ["a run that never received the outcome", (f) => { envelope(f).interactionOutcomes = []; }, "outcome_not_delivered"],
    ["a run that received a different result", (f) => { envelope(f).interactionOutcomes[0].result = { ...RESULT, reason: "Earlier text." }; }, "outcome_not_delivered"],
    ["a run that received another status", (f) => { envelope(f).interactionOutcomes[0].status = "accepted"; }, "outcome_not_delivered"],
    // The comments.
    ["a comment by another agent", (f) => { f.carriedComments[0].authorAgentId = "third-agent"; }, "comment_not_companion"],
    ["a comment by a person", (f) => { f.carriedComments[0].authorUserId = "riley"; }, "comment_not_companion"],
    ["a comment from another run of the reviewer", (f) => { f.carriedComments[0].createdByRunId = "later-review-run"; }, "comment_not_companion"],
    ["a deleted comment", (f) => { f.carriedComments[0].deleted = true; }, "comment_not_companion"],
    ["a carried comment that no longer exists", (f) => { f.carriedComments = []; }, "comment_not_companion"],
    ["a fresh comment merged into the batch (partial batch)", (f) => {
      f.candidate.queuedCommentIds = [COMMENT, "fresh"]; seed(f).wakeCommentIds = [COMMENT, "fresh"];
      f.carriedComments.push({ id: "fresh", authorAgentId: null, authorUserId: "riley", createdByRunId: null,
        createdAt: "2026-10-15T14:25:00.000Z", updatedAt: "2026-10-15T14:25:00.000Z", deleted: false });
    }, "comment_not_companion"],
    ["a comment written after the run started", (f) => { f.carriedComments[0].createdAt = "2026-10-15T14:23:05.000Z"; }, "comment_not_before_run"],
    ["a run with no start time", (f) => { f.finishingRun.startedAt = null; }, "comment_not_before_run"],
    ["a comment the run never received", (f) => { envelope(f).messages = envelope(f).messages.filter((m) => m.id !== COMMENT); }, "comment_not_delivered"],
    ["a comment edited after delivery", (f) => { f.carriedComments[0].updatedAt = "2026-10-15T14:30:00.000Z"; }, "comment_not_delivered"],
    ["a comment delivered as deleted", (f) => { envelope(f).messages[1].deleted = true; }, "comment_not_delivered"],
  ];

  it.each(keeps)("keeps the wake for %s", (_label, change, reason) => {
    expect(decideCompanionCommentReplay(facts(change))).toEqual({ kind: "keep", reason });
  });
});
