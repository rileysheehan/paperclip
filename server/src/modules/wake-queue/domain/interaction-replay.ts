// Pure rule for one duplicate class (MER-646): an interaction-resolution wake
// deferred behind the run that already applied the same resolution.
//
// When an agent reviewer resolves a card it usually posts its review comment
// from the same run a moment before the resolution. Both the comment and the
// resolution queue a wake for the assignee. The comment's run is dispatched
// after the resolution, so its execution continuation already carries the
// resolved outcome, and it is triggered by the reviewer's own comment. When
// that run succeeds and acted on the issue, the interaction wake queued behind
// it has nothing left to deliver: promoting it only starts a run that
// re-reads state and records that the verdict was already applied.
//
// This file only decides from facts. The adapter reads the rows; nothing here
// queries a database or reads the clock. Every unknown shape keeps the wake.

const INTERACTION_SOURCES = new Set([
  "issue.interaction.accept",
  "issue.interaction.reject",
  "issue.interaction.respond",
]);

// Keys a plain resolution wake carries (routes/issues.ts
// queueResolvedInteractionContinuationWakeup plus wake admission). Any other
// key means the wake carries its own effect (plan target, fresh session,
// workspace refresh, tool action, checkbox selection, item verdicts, review
// path recovery, external chat binding, resume intent...), and is kept.
const ALLOWED_PAYLOAD_KEYS = new Set([
  "issueId",
  "interactionId",
  "interactionKind",
  "interactionStatus",
  "sourceCommentId",
  "sourceRunId",
  "paperclipAgentMessage",
  "mutation",
  "commentId",
  "wakeCommentId",
  "wakeCommentIds",
  "externalChatContinuation",
  "_paperclipWakeContext",
]);
const ALLOWED_SEED_KEYS = new Set([
  "source",
  "taskId",
  "issueId",
  "taskKey",
  "projectId",
  "wakeReason",
  "wakeSource",
  "wakeTriggerDetail",
  "sourceRunId",
  "interactionId",
  "interactionKind",
  "interactionStatus",
  "sourceCommentId",
  "paperclipAgentMessage",
  "commentId",
  "wakeCommentId",
  "wakeCommentIds",
  "externalChatContinuation",
]);

export type InteractionReplayFacts = {
  candidate: {
    agentId: string;
    requestedByActorType: string | null;
    requestedByActorId: string | null;
    payload: Record<string, unknown>;
    deferredContextSeed: Record<string, unknown>;
    queuedCommentIds: string[];
    deferredCommentIds: string[];
    authorizedFailedChatRetry?: boolean;
  };
  finishingRun: {
    id: string;
    agentId: string;
    status: string;
    errorCode: string | null;
    contextSnapshot: Record<string, unknown>;
  };
  issue: {
    id: string;
    status: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
  };
  /** The current interaction row named by the wake, or null when it is missing. */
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
  /** Live (not deleted) comments on this issue written by the interaction's resolving run and agent. */
  companionCommentIds: string[];
  /** Current state of every comment id the wake carries. A missing id is absent from this list. */
  carriedComments: Array<{ id: string; updatedAt: string; deleted: boolean }>;
  /** Live comments on this issue written by the finishing run itself. */
  finishingRunCommentCount: number;
};

export type InteractionReplayKeepReason =
  | "not_interaction_wake"
  | "unrecognized_wake_context"
  | "interaction_missing"
  | "interaction_changed"
  | "not_agent_resolved"
  | "requester_not_resolver"
  | "agent_message_differs"
  | "not_same_owner"
  | "terminal_issue"
  | "finishing_run_not_succeeded"
  | "finishing_run_other_issue"
  | "finishing_run_did_not_act"
  | "outcome_not_delivered"
  | "not_triggered_by_companion"
  | "carried_comment_not_delivered";

export type InteractionReplayDecision =
  | { kind: "suppress"; interactionId: string; appliedByRunId: string }
  | { kind: "keep"; reason: InteractionReplayKeepReason };

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const string = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0) : [];

/** Order-independent JSON form, so `{a,b}` and `{b,a}` compare equal and nothing else does. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Every comment id the deferred wake would deliver, from its payload, seed and queue. */
export function interactionWakeCarriedCommentIds(candidate: InteractionReplayFacts["candidate"]): string[] {
  const payload = candidate.payload;
  const seed = candidate.deferredContextSeed;
  return [
    ...new Set([
      ...candidate.queuedCommentIds,
      ...candidate.deferredCommentIds,
      ...[payload.commentId, payload.wakeCommentId, seed.commentId, seed.wakeCommentId]
        .map(string)
        .filter((id): id is string => id !== null),
      ...strings(payload.wakeCommentIds),
      ...strings(seed.wakeCommentIds),
    ]),
  ];
}

/** Comment ids that woke the finishing run: its own wake context and its continuation's origins. */
function finishingRunOriginCommentIds(context: Record<string, unknown>): Set<string> {
  const envelope = object(context.executionContinuation);
  return new Set([
    ...[context.commentId, context.wakeCommentId].map(string).filter((id): id is string => id !== null),
    ...strings(context.wakeCommentIds),
    ...strings(envelope.originCommentIds),
  ]);
}

export function decideInteractionReplay(facts: InteractionReplayFacts): InteractionReplayDecision {
  const { candidate, finishingRun, issue, interaction } = facts;
  const payload = candidate.payload;
  const seed = candidate.deferredContextSeed;

  if (payload.mutation !== "interaction" || !INTERACTION_SOURCES.has(string(seed.source) ?? "")) {
    return { kind: "keep", reason: "not_interaction_wake" };
  }
  if (
    candidate.authorizedFailedChatRetry === true ||
    Object.keys(payload).some((key) => !ALLOWED_PAYLOAD_KEYS.has(key)) ||
    Object.keys(seed).some((key) => !ALLOWED_SEED_KEYS.has(key)) ||
    payload.externalChatContinuation === true ||
    seed.externalChatContinuation === true
  ) {
    return { kind: "keep", reason: "unrecognized_wake_context" };
  }

  const interactionId = string(seed.interactionId);
  if (
    !interaction ||
    !interactionId ||
    interaction.id !== interactionId ||
    string(payload.interactionId) !== interactionId ||
    interaction.issueId !== issue.id
  ) {
    return { kind: "keep", reason: "interaction_missing" };
  }
  if (
    interaction.status !== string(seed.interactionStatus) ||
    interaction.status !== string(payload.interactionStatus) ||
    interaction.kind !== string(seed.interactionKind) ||
    interaction.status === "pending"
  ) {
    return { kind: "keep", reason: "interaction_changed" };
  }

  // A person's decision always gets its own continuation. Only an agent
  // reviewer's resolution, made in a run that also wrote a comment, qualifies.
  if (interaction.resolvedByUserId || !interaction.resolvedByAgentId || !interaction.resolvedByRunId) {
    return { kind: "keep", reason: "not_agent_resolved" };
  }
  if (candidate.requestedByActorType !== "agent" || candidate.requestedByActorId !== interaction.resolvedByAgentId) {
    return { kind: "keep", reason: "requester_not_resolver" };
  }

  // The only text a plain resolution wake adds is the rejection reason, and it
  // must be exactly the interaction's stored reason (which the run received).
  if (payload.paperclipAgentMessage !== undefined || seed.paperclipAgentMessage !== undefined) {
    const reason = string(object(interaction.result).reason);
    const matches = (value: unknown) => {
      const message = object(value);
      return message.source === "interaction_rejection" &&
        message.sessionId === interaction.id &&
        reason !== null &&
        message.text === reason;
    };
    if (!matches(payload.paperclipAgentMessage) || !matches(seed.paperclipAgentMessage)) {
      return { kind: "keep", reason: "agent_message_differs" };
    }
  }

  if (
    candidate.agentId !== finishingRun.agentId ||
    issue.assigneeAgentId !== candidate.agentId ||
    issue.assigneeUserId
  ) {
    return { kind: "keep", reason: "not_same_owner" };
  }
  if (issue.status === "done" || issue.status === "cancelled") {
    // The existing terminal-task rule owns this case.
    return { kind: "keep", reason: "terminal_issue" };
  }
  if (finishingRun.status !== "succeeded" || finishingRun.errorCode) {
    return { kind: "keep", reason: "finishing_run_not_succeeded" };
  }
  if (string(finishingRun.contextSnapshot.issueId) !== issue.id) {
    return { kind: "keep", reason: "finishing_run_other_issue" };
  }
  if (facts.finishingRunCommentCount < 1) {
    return { kind: "keep", reason: "finishing_run_did_not_act" };
  }

  const envelope = object(finishingRun.contextSnapshot.executionContinuation);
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

  const origins = finishingRunOriginCommentIds(finishingRun.contextSnapshot);
  if (!facts.companionCommentIds.some((id) => origins.has(id))) {
    return { kind: "keep", reason: "not_triggered_by_companion" };
  }

  const deliveredMessages = Array.isArray(envelope.messages) ? envelope.messages.map(object) : [];
  for (const id of interactionWakeCarriedCommentIds(candidate)) {
    const current = facts.carriedComments.find((comment) => comment.id === id);
    const sent = deliveredMessages.find((message) => message.id === id);
    if (!current || current.deleted || !sent || sent.updatedAt !== current.updatedAt || sent.deleted === true) {
      return { kind: "keep", reason: "carried_comment_not_delivered" };
    }
  }

  return { kind: "suppress", interactionId: interaction.id, appliedByRunId: finishingRun.id };
}
