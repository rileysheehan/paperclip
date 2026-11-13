import { describe, expect, it } from "vitest";
import {
  allocateRunLanes,
  DEFAULT_MAX_CONCURRENT_CONVERSATION_RUNS,
  hasFreeRunSlot,
  isConversationLaneRun,
  returnRunSlot,
  takeRunSlot,
} from "../services/heartbeat/conversation-lane.js";

const CHAT_ISSUE = { conversationAgentId: "agent-1", conversationUserId: "user-1" };
const BOARD_ISSUE = { conversationAgentId: null, conversationUserId: null };

describe("MER-2063 conversation run lane", () => {
  it("knows a person's chat turn from board work", () => {
    expect(isConversationLaneRun({ source: "chat:telegram", issueId: "c" }, CHAT_ISSUE)).toBe(true);
    expect(isConversationLaneRun({ source: "issue.comment", issueId: "c" }, CHAT_ISSUE)).toBe(true); // web Agent Chat
    expect(isConversationLaneRun({ source: "chat:slack", issueId: "t" }, BOARD_ISSUE)).toBe(true);    // provider chat on a task
    expect(isConversationLaneRun({ source: "issue.comment", issueId: "t" }, BOARD_ISSUE)).toBe(false);
    expect(isConversationLaneRun({ source: "automation" }, null)).toBe(false);
    expect(isConversationLaneRun(null, { conversationAgentId: "agent-1", conversationUserId: null })).toBe(false);
  });

  it("the 11-13 incident: two board runs hold both shared slots, and the Telegram turn still starts", () => {
    const lanes = allocateRunLanes({
      maxConcurrentRuns: 2, maxConcurrentConversationRuns: 1,
      runningConversation: 0, runningOther: 2,
    });
    expect(lanes).toEqual({ conversationFree: 1, generalFree: 0 });
    expect(takeRunSlot(lanes, false)).toBeNull();          // more board work still waits
    expect(takeRunSlot(lanes, true)).toBe("conversation"); // the chat turn does not
    expect(hasFreeRunSlot(lanes)).toBe(false);
  });

  it("board work never uses the conversation lane", () => {
    const lanes = allocateRunLanes({ maxConcurrentRuns: 1, maxConcurrentConversationRuns: 3, runningConversation: 0, runningOther: 1 });
    expect(takeRunSlot(lanes, false)).toBeNull();
    expect(lanes).toEqual({ conversationFree: 3, generalFree: 0 });
  });

  it("a conversation turn fills its lane first, then any free shared slot", () => {
    const lanes = allocateRunLanes({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 1, runningConversation: 0, runningOther: 1 });
    expect(takeRunSlot(lanes, true)).toBe("conversation");
    expect(takeRunSlot(lanes, true)).toBe("general");
    expect(takeRunSlot(lanes, true)).toBeNull();
  });

  it("running conversation turns beyond the lane count against the shared pool", () => {
    expect(allocateRunLanes({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 1, runningConversation: 2, runningOther: 0 }))
      .toEqual({ conversationFree: 0, generalFree: 1 });
    expect(allocateRunLanes({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 1, runningConversation: 3, runningOther: 1 }))
      .toEqual({ conversationFree: 0, generalFree: 0 });
  });

  it("the lane is opt-in: the default, 0, is the old single pool", () => {
    expect(DEFAULT_MAX_CONCURRENT_CONVERSATION_RUNS).toBe(0);
    const lanes = allocateRunLanes({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 0, runningConversation: 0, runningOther: 2 });
    expect(lanes).toEqual({ conversationFree: 0, generalFree: 0 });
    expect(takeRunSlot(lanes, true)).toBeNull();
    const one = allocateRunLanes({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 0, runningConversation: 1, runningOther: 0 });
    expect(one).toEqual({ conversationFree: 0, generalFree: 1 });
  });

  it("a slot whose claim did not land goes back to the lane it came from", () => {
    const lanes = allocateRunLanes({ maxConcurrentRuns: 1, maxConcurrentConversationRuns: 1, runningConversation: 0, runningOther: 0 });
    const lane = takeRunSlot(lanes, true)!;
    expect(lane).toBe("conversation");
    returnRunSlot(lanes, lane);
    expect(lanes).toEqual({ conversationFree: 1, generalFree: 1 });
    const general = takeRunSlot(lanes, false)!;
    returnRunSlot(lanes, general);
    expect(lanes).toEqual({ conversationFree: 1, generalFree: 1 });
  });
});
