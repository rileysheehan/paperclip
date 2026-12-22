import { describe, expect, it } from "vitest";
import { telegramRingAfterMs } from "./worker.js";

describe("telegramRingAfterMs (MER-2063)", () => {
  it("is off unless an operator sets it, so replies keep editing in place", () => {
    expect(telegramRingAfterMs({})).toBeNull();
    expect(telegramRingAfterMs({ PAPERCLIP_CHAT_TELEGRAM_RING_AFTER_MS: "" })).toBeNull();
    expect(telegramRingAfterMs({ PAPERCLIP_CHAT_TELEGRAM_RING_AFTER_MS: "soon" })).toBeNull();
    expect(telegramRingAfterMs({ PAPERCLIP_CHAT_TELEGRAM_RING_AFTER_MS: "-1" })).toBeNull();
  });
  it("reads a non-negative threshold in milliseconds", () => {
    expect(telegramRingAfterMs({ PAPERCLIP_CHAT_TELEGRAM_RING_AFTER_MS: "5000" })).toBe(5000);
    expect(telegramRingAfterMs({ PAPERCLIP_CHAT_TELEGRAM_RING_AFTER_MS: "0" })).toBe(0);
  });
});
