/**
 * MER-2063: a person's chat turn has its own run lane.
 *
 * Before this, every run of an agent shared `maxConcurrentRuns`, so a Telegram or Agent Chat message waited behind
 * the agent's board work: on 2026-11-13 a reply sat "queued" for 7 minutes while two board/automation runs held both
 * slots, and only started because one was cancelled for an unrelated reassignment. A conversation turn now has
 * `maxConcurrentConversationRuns` slots of its own. It is opt-in: the default 0 is the old single pool, so nothing
 * changes until an agent sets it. Board work never uses the conversation lane; a conversation turn uses its lane
 * first and then any free shared slot.
 */
import { parseObject } from "../../adapters/utils.js";
import { isConversation } from "../agent-conversations.js";

export const DEFAULT_MAX_CONCURRENT_CONVERSATION_RUNS = 0;

type ConversationIssue = { conversationAgentId?: string | null; conversationUserId?: string | null };

/** A run that answers a person: any run on an Agent Chat conversation issue, or a provider chat turn (`chat:*`). */
export function isConversationLaneRun(
  contextSnapshot: unknown,
  issue: ConversationIssue | null | undefined,
): boolean {
  const source = parseObject(contextSnapshot).source;
  if (typeof source === "string" && source.trim().startsWith("chat:")) return true;
  return isConversation(issue as Parameters<typeof isConversation>[0]);
}

export type RunLanes = { conversationFree: number; generalFree: number };

/**
 * Free slots per lane. Running conversation turns fill their lane first; any beyond it count against the shared
 * pool, as do all other runs.
 */
export function allocateRunLanes(input: {
  maxConcurrentRuns: number;
  maxConcurrentConversationRuns: number;
  runningConversation: number;
  runningOther: number;
}): RunLanes {
  const lane = Math.max(0, Math.floor(input.maxConcurrentConversationRuns));
  const inLane = Math.min(input.runningConversation, lane);
  const overflow = input.runningConversation - inLane;
  return {
    conversationFree: lane - inLane,
    generalFree: Math.max(0, input.maxConcurrentRuns - input.runningOther - overflow),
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
