// Pure rule for the mirror of the MER-646 duplicate class (MER-1176): a review
// comment's wake deferred behind the run that already received that comment.
//
// An agent reviewer's run resolves a card and posts its review comment. Both
// queue a wake for the assignee, deferred while the issue's execution is held,
// and promoted one per release in the order they were written. When the card
// was resolved FIRST, the resolution's wake runs first; by the time that run
// starts, the reviewer's comment already exists and is delivered in the run's
// execution continuation. The comment's wake queued behind it then carries
// nothing the owner has not received: promoting it only starts a run that
// re-reads state and records that the review was already answered
// (MER-985: ten such runs on 2026-10-15). The opposite order is the MER-646
// rule's (domain/interaction-replay.ts) and is unchanged.
//
// The comment wake is cancelled only when every one of these is proven from
// stored rows: the finishing run is the same agent's succeeded run on this
// issue, woken by an agent reviewer's resolution of a card on this issue, with
// that resolution delivered to it unchanged; the comment wake was requested by
// that reviewer and carries only plain comment-wake keys; EVERY comment it
// would deliver was written by the run that resolved the card, by that
// reviewer, before the finishing run started, was delivered to the finishing
// run, and is neither edited since nor deleted. Anything missing, extra or
// ambiguous keeps the wake.
//
// This file only decides from facts. The adapter reads the rows; nothing here
// queries a database or reads the clock.

import { canonicalJson, interactionWakeCarriedCommentIds } from "./interaction-replay.js";

const INTERACTION_SOURCES = new Set([
  "issue.interaction.accept",
  "issue.interaction.reject",
  "issue.interaction.respond",
]);

// Keys a plain comment wake carries (routes/issues.ts comment wake plus wake
// admission, as stored on the live 2026.1012.0 rows). Any other key means the
// wake carries more than the comment (an interaction, a resume intent, a
// recovery, a fresh session, an external chat binding...), and is kept.
const ALLOWED_PAYLOAD_KEYS = new Set([
  "issueId",
  "mutation",
  "commentId",
  "wakeCommentId",
  "wakeCommentIds",
  "_paperclipWakeContext",
]);
const ALLOWED_SEED_KEYS = new Set([
  "source",
  "taskId",
  "issueId",
  "taskKey",
  "projectId",
  "commentId",
  "wakeReason",
  "wakeSource",
  "wakeCommentId",
  "wakeCommentIds",
  "wakeTriggerDetail",
]);

export type CompanionCommentReplayFacts = {
  candidate: {
    agentId: string;
    requestedByActorType: string | null;
    requestedByActorId: string | null;
    payload: Record<string, unknown>;
    deferredContextSeed: Record<string, unknown>;
    queuedCommentIds: string[];
    deferredCommentIds: string[];
    wakeReason: string | null;
    preservesIndependentContinuation: boolean;
    authorizedFailedChatRetry?: boolean;
  };
  finishingRun: {
    id: string;
    agentId: string;
    status: string;
    errorCode: string | null;
    contextSnapshot: Record<string, unknown>;
    /** ISO time the finishing run started, or null when it has none. */
    startedAt: string | null;
  };
  issue: {
    id: string;
    status: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
  };
  /** The current interaction row the finishing run's context names, or null when it is missing. */
  interaction: {
    id: string;
    issueId: string;
    kind: string;
    status: string;
    result: unknown;
    resolvedByAgentId: string | null;
    resolvedByUserId: string | null;
    resolvedByRunId: string | null;
  } | null;
  /** Current state of every comment id the wake carries, on this issue. A missing id is absent from this list. */
  carriedComments: Array<{
    id: string;
    authorAgentId: string | null;
    authorUserId: string | null;
    createdByRunId: string | null;
    /** ISO times. */
    createdAt: string;
    updatedAt: string;
    deleted: boolean;
  }>;
};

export type CompanionCommentReplayKeepReason =
  | "not_comment_wake"
  | "unrecognized_wake_context"
  | "no_carried_comments"
  | "not_same_owner"
  | "terminal_issue"
  | "finishing_run_not_succeeded"
  | "finishing_run_other_issue"
  | "finishing_run_not_interaction_wake"
  | "interaction_missing"
  | "interaction_changed"
  | "not_agent_resolved"
  | "requester_not_resolver"
  | "outcome_not_delivered"
  | "comment_not_companion"
  | "comment_not_before_run"
  | "comment_not_delivered";

export type CompanionCommentReplayDecision =
  | { kind: "suppress"; interactionId: string; commentIds: string[]; deliveredToRunId: string }
  | { kind: "keep"; reason: CompanionCommentReplayKeepReason };

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const string = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

export function decideCompanionCommentReplay(facts: CompanionCommentReplayFacts): CompanionCommentReplayDecision {
  const { candidate, finishingRun, issue, interaction } = facts;
  const payload = candidate.payload;
  const seed = candidate.deferredContextSeed;

  if (
    payload.mutation !== "comment" ||
    string(seed.source) !== "issue.comment" ||
    (candidate.wakeReason ?? string(seed.wakeReason)) !== "issue_commented" ||
    string(seed.wakeReason) !== "issue_commented"
  ) {
    return { kind: "keep", reason: "not_comment_wake" };
  }
  if (
    candidate.authorizedFailedChatRetry === true ||
    candidate.preservesIndependentContinuation ||
    Object.keys(payload).some((key) => !ALLOWED_PAYLOAD_KEYS.has(key)) ||
    Object.keys(seed).some((key) => !ALLOWED_SEED_KEYS.has(key))
  ) {
    return { kind: "keep", reason: "unrecognized_wake_context" };
  }
  const commentIds = interactionWakeCarriedCommentIds({
    agentId: candidate.agentId,
    requestedByActorType: candidate.requestedByActorType,
    requestedByActorId: candidate.requestedByActorId,
    payload,
    deferredContextSeed: seed,
    queuedCommentIds: candidate.queuedCommentIds,
    deferredCommentIds: candidate.deferredCommentIds,
  });
  if (commentIds.length === 0) return { kind: "keep", reason: "no_carried_comments" };

  if (
    candidate.agentId !== finishingRun.agentId ||
    issue.assigneeAgentId !== candidate.agentId ||
    issue.assigneeUserId
  ) {
    return { kind: "keep", reason: "not_same_owner" };
  }
  if (issue.status === "done" || issue.status === "cancelled") {
    // A comment on a closed issue may reopen it; the existing promotion rule owns that.
    return { kind: "keep", reason: "terminal_issue" };
  }
  if (finishingRun.status !== "succeeded" || finishingRun.errorCode) {
    return { kind: "keep", reason: "finishing_run_not_succeeded" };
  }
  const context = finishingRun.contextSnapshot;
  if (string(context.issueId) !== issue.id) {
    return { kind: "keep", reason: "finishing_run_other_issue" };
  }
  const interactionId = string(context.interactionId);
  if (!INTERACTION_SOURCES.has(string(context.source) ?? "") || !interactionId) {
    return { kind: "keep", reason: "finishing_run_not_interaction_wake" };
  }

  if (!interaction || interaction.id !== interactionId || interaction.issueId !== issue.id) {
    return { kind: "keep", reason: "interaction_missing" };
  }
  if (
    interaction.status === "pending" ||
    interaction.status !== string(context.interactionStatus) ||
    interaction.kind !== string(context.interactionKind)
  ) {
    return { kind: "keep", reason: "interaction_changed" };
  }
  // A person's decision and its words always get their own continuation.
  if (interaction.resolvedByUserId || !interaction.resolvedByAgentId || !interaction.resolvedByRunId) {
    return { kind: "keep", reason: "not_agent_resolved" };
  }
  if (candidate.requestedByActorType !== "agent" || candidate.requestedByActorId !== interaction.resolvedByAgentId) {
    return { kind: "keep", reason: "requester_not_resolver" };
  }

  const envelope = object(context.executionContinuation);
  const delivered = Array.isArray(envelope.interactionOutcomes)
    ? envelope.interactionOutcomes.map(object).find((outcome) => outcome.id === interaction.id)
    : undefined;
  if (
    !delivered ||
    delivered.kind !== interaction.kind ||
    delivered.status !== interaction.status ||
    canonicalJson(delivered.result) !== canonicalJson(interaction.result)
  ) {
    return { kind: "keep", reason: "outcome_not_delivered" };
  }

  const startedAt = finishingRun.startedAt ? Date.parse(finishingRun.startedAt) : Number.NaN;
  const deliveredMessages = Array.isArray(envelope.messages) ? envelope.messages.map(object) : [];
  for (const id of commentIds) {
    const current = facts.carriedComments.find((comment) => comment.id === id);
    if (
      !current ||
      current.deleted ||
      current.authorUserId ||
      current.authorAgentId !== interaction.resolvedByAgentId ||
      current.createdByRunId !== interaction.resolvedByRunId
    ) {
      return { kind: "keep", reason: "comment_not_companion" };
    }
    const createdAt = Date.parse(current.createdAt);
    if (!Number.isFinite(startedAt) || !Number.isFinite(createdAt) || createdAt >= startedAt) {
      return { kind: "keep", reason: "comment_not_before_run" };
    }
    const sent = deliveredMessages.find((message) => message.id === id);
    if (!sent || sent.deleted === true || sent.updatedAt !== current.updatedAt) {
      return { kind: "keep", reason: "comment_not_delivered" };
    }
  }

  return { kind: "suppress", interactionId: interaction.id, commentIds, deliveredToRunId: finishingRun.id };
}
