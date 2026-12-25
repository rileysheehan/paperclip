/**
 * MER-2063: a person's chat turn has its own run lane.
 *
 * Before this, every run of an agent shared `maxConcurrentRuns`, so a Telegram or Agent Chat message waited behind
 * the agent's board work: on 2026-11-13 a reply sat "queued" for 7 minutes while two board/automation runs held both
 * slots, and only started because one was cancelled for an unrelated reassignment. A conversation turn now has
 * `maxConcurrentConversationRuns` slots of its own. It is opt-in: the default 0 is the old single pool and the old code
 * path, so nothing changes until an agent sets it. Only work a person started may use the lane (MER-2384): a run woken
 * by a comment a human wrote, on a conversation issue by that conversation's own user, or from a provider chat
 * (`chat:*`). Timers, automation and agent comments never borrow it merely because they name a conversation. Board
 * work never uses the lane; a person's turn uses its lane first, then any free shared slot. The agent never runs more
 * than `maxConcurrentRuns + maxConcurrentConversationRuns` at once, including while runs drain after a limit is lowered.
 */
import { chatConversations, chatDeliveries, heartbeatRuns, issueComments, issues, type Db } from "@paperclipai/db";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { parseObject } from "../../adapters/utils.js";
import { isConversation } from "../agent-conversations.js";

export const DEFAULT_MAX_CONCURRENT_CONVERSATION_RUNS = 0;

type ConversationIssue = { conversationAgentId?: string | null; conversationUserId?: string | null };

/** Who wrote a wake comment, as stored on the comment row (never as claimed by the wake's context). */
export type WakeCommentAuthor = {
  issueId: string;
  authorUserId: string | null;
  authorAgentId: string | null;
};

/** The comment ids a run's context names as what woke it (`wakeCommentId` and coalesced `wakeCommentIds`). */
export function wakeCommentIdsOf(contextSnapshot: unknown): string[] {
  const context = parseObject(contextSnapshot);
  const ids: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim() && !ids.includes(value.trim())) ids.push(value.trim());
  };
  add(context.wakeCommentId);
  if (Array.isArray(context.wakeCommentIds)) context.wakeCommentIds.forEach(add);
  return ids;
}

/**
 * A run that answers a person: woken by at least one comment on its own issue that a human wrote (no agent author).
 * On an Agent Chat conversation issue that human must be the conversation's user; elsewhere the run must come from a
 * provider chat (`source` `chat:*`). The outer invocation source is not consulted: a web Agent Chat turn may be
 * labelled `automation` and still be a person's turn.
 */
export function isConversationLaneRun(
  contextSnapshot: unknown,
  issue: ConversationIssue | null | undefined,
  authors: ReadonlyMap<string, WakeCommentAuthor>,
): boolean {
  const context = parseObject(contextSnapshot);
  const issueId = typeof context.issueId === "string" ? context.issueId.trim() : "";
  if (!issueId) return false;
  const conversation = isConversation(issue as Parameters<typeof isConversation>[0]);
  const source = typeof context.source === "string" ? context.source.trim() : "";
  if (!conversation && !source.startsWith("chat:")) return false;
  return wakeCommentIdsOf(contextSnapshot).some((id) => {
    const author = authors.get(id);
    if (!author || author.issueId !== issueId) return false;
    if (!author.authorUserId || author.authorAgentId) return false;
    return conversation ? author.authorUserId === issue?.conversationUserId : true;
  });
}

export type RunLanes = { conversationFree: number; generalFree: number };

/**
 * Free slots per lane. Running conversation turns fill their lane first; any beyond it count against the shared
 * pool, as do all other runs. Neither lane admits a run above the combined ceiling, so after `maxConcurrentRuns` is
 * lowered, the runs already going drain before anything new starts.
 */
export function allocateRunLanes(input: {
  maxConcurrentRuns: number;
  maxConcurrentConversationRuns: number;
  runningConversation: number;
  runningOther: number;
}): RunLanes {
  const shared = Math.max(0, Math.floor(input.maxConcurrentRuns));
  const lane = Math.max(0, Math.floor(input.maxConcurrentConversationRuns));
  const total = input.runningConversation + input.runningOther;
  const inLane = Math.min(input.runningConversation, lane);
  const overflow = input.runningConversation - inLane;
  const generalFree = Math.max(0, shared - input.runningOther - overflow);
  const underCeiling = Math.max(0, shared + lane - total);
  return {
    conversationFree: Math.max(0, Math.min(lane - inLane, underCeiling - generalFree)),
    generalFree,
  };
}

export function hasFreeRunSlot(lanes: RunLanes): boolean {
  return lanes.conversationFree > 0 || lanes.generalFree > 0;
}

export type RunLane = "conversation" | "general";

/** Take a slot for one queued run: a conversation turn uses its own lane first, then the shared pool. */
export function takeRunSlot(lanes: RunLanes, conversation: boolean): RunLane | null {
  if (conversation && lanes.conversationFree > 0) {
    lanes.conversationFree -= 1;
    return "conversation";
  }
  if (lanes.generalFree > 0) {
    lanes.generalFree -= 1;
    return "general";
  }
  return null;
}

/** Give back a slot taken for a run whose claim did not land (rejected, deferred or not claimed). */
export function returnRunSlot(lanes: RunLanes, lane: RunLane): void {
  if (lane === "conversation") lanes.conversationFree += 1;
  else lanes.generalFree += 1;
}

/**
 * Which of these runs are a person's conversation turns (`isConversationLaneRun`), read from the issue and comment rows
 * through `executor` (the claim transaction at claim time). MER-2653: 1120 checks the run limit again inside the claim,
 * so the lane must be decided there from the same rows as in the dispatcher.
 */
export async function conversationLaneRunIds(
  executor: Pick<Db, "select">,
  companyId: string,
  runs: ReadonlyArray<{ id: string; contextSnapshot: unknown }>,
): Promise<Set<string>> {
  const issueIds = [...new Set(runs.flatMap((run) => {
    const issueId = parseObject(run.contextSnapshot).issueId;
    return typeof issueId === "string" && issueId.trim() ? [issueId.trim()] : [];
  }))];
  if (issueIds.length === 0) return new Set();
  const issueRows = await executor
    .select({ id: issues.id, conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds)));
  const byId = new Map(issueRows.map((row) => [row.id, row]));
  const commentIds = [...new Set(runs.flatMap((run) => wakeCommentIdsOf(run.contextSnapshot)))];
  const authorRows = commentIds.length > 0
    ? await executor
      .select({
        id: issueComments.id,
        issueId: issueComments.issueId,
        authorUserId: issueComments.authorUserId,
        authorAgentId: issueComments.authorAgentId,
      })
      .from(issueComments)
      .where(and(eq(issueComments.companyId, companyId), inArray(issueComments.id, commentIds)))
    : [];
  const authors = new Map<string, WakeCommentAuthor>(authorRows.map((row) => [row.id, row]));
  const laneRuns = new Set<string>();
  for (const run of runs) {
    const issueId = parseObject(run.contextSnapshot).issueId;
    const issue = typeof issueId === "string" ? byId.get(issueId.trim()) : null;
    if (isConversationLaneRun(run.contextSnapshot, issue, authors)) laneRuns.add(run.id);
  }
  return laneRuns;
}

export const CONVERSATION_BATCH_RECHECK_MS = 1_000;
/** A message that cannot be taken in (a stuck download, a provider retry) never holds the turn longer than this. */
const CONVERSATION_BATCH_HOLD_LIMIT_MS = 15_000;

/**
 * True while a direct message for the same Agent Chat conversation is received but not yet admitted. Messages sent in
 * a burst, or held by the provider while this server was unreachable, are taken in one after another within a second
 * or two. A turn that started on the first one would answer it alone and leave the rest to a second reply.
 */
export async function conversationMessageArriving(
  db: Pick<Db, "select">,
  run: { id: string; companyId: string; createdAt: Date },
): Promise<boolean> {
  if (Date.now() - run.createdAt.getTime() > CONVERSATION_BATCH_HOLD_LIMIT_MS) return false;
  const rows = await db.select({ id: chatDeliveries.id }).from(heartbeatRuns)
    .innerJoin(chatConversations, and(eq(chatConversations.companyId, heartbeatRuns.companyId),
      sql`${chatConversations.id}::text = ${heartbeatRuns.contextSnapshot}->>'chatConversationId'`))
    .innerJoin(issues, and(eq(issues.id, chatConversations.issueId), eq(issues.companyId, heartbeatRuns.companyId),
      isNotNull(issues.conversationAgentId)))
    .innerJoin(chatDeliveries, and(eq(chatDeliveries.companyId, heartbeatRuns.companyId),
      eq(chatDeliveries.endpointId, chatConversations.endpointId),
      eq(chatDeliveries.eventKind, "direct_message"),
      inArray(chatDeliveries.state, ["received", "retry", "processing"]),
      sql`${chatDeliveries.normalizedEvent}->'conversation'->>'externalThreadId' = ${chatConversations.externalThreadId}`))
    .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)))
    .limit(1);
  return rows.length > 0;
}
