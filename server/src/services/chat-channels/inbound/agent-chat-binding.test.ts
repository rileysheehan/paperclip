import { describe, expect, it } from "vitest";
import { agentChatBindingRequested } from "./agent-chat-binding.js";

const agentChat = { executionDefaults: { conversationTarget: "agent_chat" as const } };

describe("agentChatBindingRequested (MER-2063 phase 3)", () => {
  it("binds a linked person's direct message when the endpoint opts in", () => {
    expect(agentChatBindingRequested(agentChat, { isDM: true }, "direct_message", "user-1")).toBe(true);
  });

  it("keeps per-conversation tasks by default", () => {
    expect(agentChatBindingRequested({ executionDefaults: null }, { isDM: true }, "direct_message", "user-1")).toBe(false);
    expect(agentChatBindingRequested({ executionDefaults: { conversationTarget: "task" } }, { isDM: true }, "direct_message", "user-1")).toBe(false);
  });

  it("never binds an unlinked sender", () => {
    expect(agentChatBindingRequested(agentChat, { isDM: true }, "direct_message", null)).toBe(false);
  });

  it("never binds a group chat or a forum topic", () => {
    expect(agentChatBindingRequested(agentChat, { isDM: false }, "channel", "user-1")).toBe(false);
    expect(agentChatBindingRequested(agentChat, { isDM: true }, "native_thread", "user-1")).toBe(false);
  });

  it("refuses a malformed setting instead of guessing", () => {
    expect(agentChatBindingRequested({ executionDefaults: { conversationTarget: "everything" } as never }, { isDM: true }, "direct_message", "user-1")).toBe(false);
  });
});
