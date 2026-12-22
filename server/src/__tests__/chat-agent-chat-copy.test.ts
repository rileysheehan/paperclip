import { describe, expect, it } from "vitest";
import { safeMilestoneText } from "../services/chat-run-publications.js";

// MER-2063 phase 3 (Wren's MER-2280 copy pass): a bot bound to Agent Chat is one
// ongoing conversation, so its recovery lines talk about the conversation, not a task.
describe("safeMilestoneText on an Agent Chat bot", () => {
  const base = { agentName: "Keely", issueId: "i-1", publicBaseUrl: "https://pc.example" };

  it("says a turn finished without a reply, and points at the conversation", () => {
    expect(safeMilestoneText({ ...base, milestone: "completed", agentChat: true }))
      .toBe("Keely finished without a reply. Open this conversation in Paperclip: https://pc.example/issues/i-1");
  });

  it("keeps the task wording for an ordinary task-mode bot", () => {
    expect(safeMilestoneText({ ...base, milestone: "completed" }))
      .toBe("Keely has no final response to show yet. Open the task in Paperclip: https://pc.example/issues/i-1");
  });

  it("uses the conversation tail for a stopped turn without a link", () => {
    expect(safeMilestoneText({ ...base, publicBaseUrl: null, milestone: "failed", agentChat: true }))
      .toBe("Keely stopped before completing this turn. Open this conversation in Paperclip for details.");
  });

  it("leaves working and requested-stop lines unchanged", () => {
    expect(safeMilestoneText({ ...base, milestone: "working", agentChat: true })).toBe("Keely is working…");
    expect(safeMilestoneText({ ...base, milestone: "failed", errorCode: "chat_session_stopped", agentChat: true }))
      .toBe("Keely stopped at your request.");
  });
});
