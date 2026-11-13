import { describe, expect, it } from "vitest";
import {
  allocateRunLanes,
  DEFAULT_MAX_CONCURRENT_CONVERSATION_RUNS,
  hasFreeRunSlot,
  isConversationLaneRun,
  returnRunSlot,
  takeRunSlot,
  wakeCommentIdsOf,
  type WakeCommentAuthor,
} from "../services/heartbeat/conversation-lane.js";

const CHAT_ISSUE = { conversationAgentId: "agent-1", conversationUserId: "riley" };
const BOARD_ISSUE = { conversationAgentId: null, conversationUserId: null };
const authors = new Map<string, WakeCommentAuthor>([
  ["riley-on-chat", { issueId: "c", authorUserId: "riley", authorAgentId: null }],
  ["other-user-on-chat", { issueId: "c", authorUserId: "someone-else", authorAgentId: null }],
  ["agent-on-chat", { issueId: "c", authorUserId: null, authorAgentId: "agent-1" }],
  ["agent-for-user-on-chat", { issueId: "c", authorUserId: "riley", authorAgentId: "agent-1" }],
  ["riley-on-task", { issueId: "t", authorUserId: "riley", authorAgentId: null }],
]);

describe("MER-2063 conversation run lane: who may use it", () => {
  it("a conversation turn qualifies only when its own user's comment woke it", () => {
    expect(isConversationLaneRun({ issueId: "c", wakeCommentId: "riley-on-chat" }, CHAT_ISSUE, authors)).toBe(true);
    // a web Agent Chat turn labelled automation is still a person's turn
    expect(isConversationLaneRun({ issueId: "c", source: "automation", wakeCommentId: "riley-on-chat" }, CHAT_ISSUE, authors)).toBe(true);
    // coalesced: any one human wake comment is enough
    expect(isConversationLaneRun({ issueId: "c", wakeCommentId: "agent-on-chat", wakeCommentIds: ["agent-on-chat", "riley-on-chat"] }, CHAT_ISSUE, authors)).toBe(true);
  });

  it("timers, automation and agent comments never borrow it (MER-2384)", () => {
    expect(isConversationLaneRun({ issueId: "c", source: "automation" }, CHAT_ISSUE, authors)).toBe(false);
    expect(isConversationLaneRun({ issueId: "c", source: "timer", wakeReason: "heartbeat_timer" }, CHAT_ISSUE, authors)).toBe(false);
    expect(isConversationLaneRun({ issueId: "c", wakeCommentId: "agent-on-chat" }, CHAT_ISSUE, authors)).toBe(false);
    expect(isConversationLaneRun({ issueId: "c", wakeCommentId: "agent-for-user-on-chat" }, CHAT_ISSUE, authors)).toBe(false);
    expect(isConversationLaneRun({ issueId: "c", wakeCommentId: "other-user-on-chat" }, CHAT_ISSUE, authors)).toBe(false);
    expect(isConversationLaneRun({ issueId: "c", wakeCommentId: "unknown" }, CHAT_ISSUE, authors)).toBe(false);
  });

  it("a comment from another issue or a missing issue id does not qualify", () => {
    expect(isConversationLaneRun({ issueId: "c", wakeCommentId: "riley-on-task" }, CHAT_ISSUE, authors)).toBe(false);
    expect(isConversationLaneRun({ wakeCommentId: "riley-on-chat" }, CHAT_ISSUE, authors)).toBe(false);
  });

  it("on an ordinary task, only a provider chat turn woken by a person qualifies; a chat:* label alone does not", () => {
    expect(isConversationLaneRun({ issueId: "t", source: "chat:slack", wakeCommentId: "riley-on-task" }, BOARD_ISSUE, authors)).toBe(true);
    expect(isConversationLaneRun({ issueId: "t", source: "chat:slack" }, BOARD_ISSUE, authors)).toBe(false);
    expect(isConversationLaneRun({ issueId: "t", source: "issue.comment", wakeCommentId: "riley-on-task" }, BOARD_ISSUE, authors)).toBe(false);
  });

  it("reads wakeCommentId and coalesced wakeCommentIds once each", () => {
    expect(wakeCommentIdsOf({ wakeCommentId: "a", wakeCommentIds: ["a", "b", 3, " "] })).toEqual(["a", "b"]);
    expect(wakeCommentIdsOf(null)).toEqual([]);
  });
});

describe("MER-2063 conversation run lane: slots", () => {
  it("the 11-13 incident: two board runs hold both shared slots, and the person's turn still starts", () => {
    const lanes = allocateRunLanes({ maxConcurrentRuns: 2, maxConcurrentConversationRuns: 1, runningConversation: 0, runningOther: 2 });
    expect(lanes).toEqual({ conversationFree: 1, generalFree: 0 });
    expect(takeRunSlot(lanes, false)).toBeNull();
    expect(takeRunSlot(lanes, true)).toBe("conversation");
    expect(hasFreeRunSlot(lanes)).toBe(false);
  });

  it("board work never uses the conversation lane", () => {
    const lanes = allocateRunLanes({ maxConcurrentRuns: 1, maxConcurrentConversationRuns: 3, runningConversation: 0, runningOther: 1 });
    expect(takeRunSlot(lanes, false)).toBeNull();
    expect(lanes).toEqual({ conversationFree: 3, generalFree: 0 });
  });

  it("a person's turn fills its lane first, then any free shared slot", () => {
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

  it("after the shared limit is lowered, nothing new starts until the running work drains (MER-2384)", () => {
    // two board runs admitted under maxConcurrentRuns 2 are still running when it is lowered to 1
    expect(allocateRunLanes({ maxConcurrentRuns: 1, maxConcurrentConversationRuns: 1, runningConversation: 0, runningOther: 2 }))
      .toEqual({ conversationFree: 0, generalFree: 0 });
    expect(allocateRunLanes({ maxConcurrentRuns: 1, maxConcurrentConversationRuns: 1, runningConversation: 0, runningOther: 1 }))
      .toEqual({ conversationFree: 1, generalFree: 0 });
    expect(allocateRunLanes({ maxConcurrentRuns: 0, maxConcurrentConversationRuns: 2, runningConversation: 1, runningOther: 2 }))
      .toEqual({ conversationFree: 0, generalFree: 0 });
  });

  it("never admits above the combined ceiling, for every small state and order", () => {
    const orders = [[true, true, true, true], [false, true, false, true], [true, false, true, false], [false, false, true, true]];
    for (let shared = 0; shared <= 4; shared++) {
      for (let lane = 0; lane <= 3; lane++) {
        for (let conv = 0; conv <= 6; conv++) {
          for (let other = 0; other <= 6; other++) {
            for (const order of orders) {
              const lanes = allocateRunLanes({ maxConcurrentRuns: shared, maxConcurrentConversationRuns: lane, runningConversation: conv, runningOther: other });
              let admittedOther = 0, admittedConv = 0;
              for (let i = 0; i < 12; i++) {
                const isConv = order[i % order.length]!;
                const took = takeRunSlot(lanes, isConv);
                if (took && isConv) admittedConv++;
                if (took && !isConv) admittedOther++;
              }
              if (admittedConv + admittedOther > 0) expect(conv + other + admittedConv + admittedOther).toBeLessThanOrEqual(shared + lane);
              // board work never exceeds the shared limit
              if (admittedOther > 0) expect(other + Math.max(0, conv - lane) + admittedOther).toBeLessThanOrEqual(shared);
            }
          }
        }
      }
    }
  });

  it("the lane is opt-in: the default, 0, is the old single pool", () => {
    expect(DEFAULT_MAX_CONCURRENT_CONVERSATION_RUNS).toBe(0);
    for (let shared = 0; shared <= 4; shared++) {
      for (let running = 0; running <= 6; running++) {
        for (let conv = 0; conv <= running; conv++) {
          expect(allocateRunLanes({ maxConcurrentRuns: shared, maxConcurrentConversationRuns: 0, runningConversation: conv, runningOther: running - conv }))
            .toEqual({ conversationFree: 0, generalFree: Math.max(0, shared - running) });
        }
      }
    }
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
