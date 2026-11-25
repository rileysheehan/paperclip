import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelegramAdapter } from "@chat-adapter/telegram";
import { projectSafeChatPublication } from "../../chat-publication-projection.js";
import {
  installSilentTelegramDelivery,
  isSilentChatPublication,
  silentTelegramSendPayload,
  withSilentTelegramDelivery,
} from "./silent-delivery.js";

// MER-2787: a conversation turn's post-answer notice is delivered to Telegram without a notification sound; every
// other publication keeps Telegram's default (it rings).

type Sent = { method: string; body: Record<string, unknown> };

function stubTelegram(): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const method = new URL(String(url)).pathname.split("/").at(-1)!;
      const body = init.body instanceof FormData
        ? Object.fromEntries(init.body.entries())
        : JSON.parse(String(init.body ?? "{}"));
      sent.push({ method, body });
      await new Promise((resolve) => setTimeout(resolve, 1));
      return Response.json({
        ok: true,
        result: method.startsWith("edit")
          ? { message_id: 7, chat: { id: 456, type: "private" }, date: 1, text: String(body.text ?? "") }
          : {
              message_id: sent.length + 70,
              chat: { id: 456, type: "private" },
              date: 1,
              text: String(body.text ?? ""),
            },
      });
    }),
  );
  return sent;
}

function adapter() {
  const telegram = createTelegramAdapter({ botToken: "123:synthetic", userName: "fixture_bot" });
  installSilentTelegramDelivery(telegram);
  return telegram;
}

describe("silent Telegram delivery (MER-2787)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("rings by default: a post outside the silent scope sends no disable_notification", async () => {
    const sent = stubTelegram();
    await adapter().postMessage("telegram:456", { markdown: "Here is your answer." });
    const posts = sent.filter((s) => s.method.startsWith("send"));
    expect(posts.length).toBeGreaterThan(0);
    for (const post of posts) expect(post.body).not.toHaveProperty("disable_notification");
  });

  it("a silent post reaches Telegram as a delivered message with disable_notification", async () => {
    const sent = stubTelegram();
    const posted = await withSilentTelegramDelivery(true, () =>
      adapter().postMessage("telegram:456", {
        markdown: "💾 Self-improvement review: Skill 'mercury-job-alert-triage' patched",
      }));
    expect(posted.id).toBeTruthy();
    const posts = sent.filter((s) => s.method.startsWith("send") && s.method !== "sendChatAction");
    expect(posts.length).toBeGreaterThan(0);
    for (const post of posts) {
      expect(post.body).toMatchObject({ chat_id: "456", disable_notification: true });
      expect(String(post.body.text ?? (post.body.rich_message as { markdown?: string })?.markdown))
        .toContain("Self-improvement review");
    }
  });

  it("withSilentTelegramDelivery(false) leaves the post ringing", async () => {
    const sent = stubTelegram();
    await withSilentTelegramDelivery(false, () => adapter().postMessage("telegram:456", { markdown: "Answer" }));
    for (const post of sent) expect(post.body).not.toHaveProperty("disable_notification");
  });

  it("keeps concurrent posts apart: only the silent one is silenced", async () => {
    const sent = stubTelegram();
    const telegram = adapter();
    await Promise.all([
      withSilentTelegramDelivery(true, () => telegram.postMessage("telegram:456", { markdown: "notice" })),
      telegram.postMessage("telegram:456", { markdown: "answer" }),
      withSilentTelegramDelivery(false, () => telegram.postMessage("telegram:456", { markdown: "approval" })),
    ]);
    const byText = (t: string) => sent.filter((s) =>
      s.method.startsWith("send") &&
      String(s.body.text ?? (s.body.rich_message as { markdown?: string })?.markdown) === t);
    expect(byText("notice").every((s) => s.body.disable_notification === true)).toBe(true);
    expect(byText("notice").length).toBeGreaterThan(0);
    for (const t of ["answer", "approval"]) {
      expect(byText(t).length).toBeGreaterThan(0);
      for (const s of byText(t)) expect(s.body).not.toHaveProperty("disable_notification");
    }
  });

  it("never touches edits, chat actions or drafts, even inside the scope", async () => {
    await withSilentTelegramDelivery(true, async () => {
      for (const method of ["editMessageText", "sendChatAction", "sendMessageDraft", "deleteMessage", "getMe"]) {
        expect(silentTelegramSendPayload(method, { chat_id: "1" })).toEqual({ chat_id: "1" });
      }
      expect(silentTelegramSendPayload("sendMessage", { chat_id: "1" }))
        .toEqual({ chat_id: "1", disable_notification: true });
      expect(silentTelegramSendPayload("sendMessage", undefined)).toBeUndefined();
    });
  });

  it("silences a multipart upload without mutating the caller's form", async () => {
    const form = new FormData();
    form.append("chat_id", "1");
    const out = await withSilentTelegramDelivery(true, async () => silentTelegramSendPayload("sendDocument", form));
    expect(out).toBeInstanceOf(FormData);
    expect((out as FormData).get("disable_notification")).toBe("true");
    expect((out as FormData).get("chat_id")).toBe("1");
    expect(form.has("disable_notification")).toBe(false);
  });

  it("leaves an adapter without the Telegram send contract as it is (the notice rings; nothing is refused)", () => {
    const other = { postMessage: () => undefined };
    expect(installSilentTelegramDelivery(other)).toBe(false);
    expect(Object.keys(other)).toEqual(["postMessage"]);
    expect(installSilentTelegramDelivery(createTelegramAdapter({ botToken: "123:synthetic", userName: "b" })))
      .toBe(true);
  });

  it("the publication payload carries silent only when asked", () => {
    const base = { classification: "external" as const, source: "agent_comment" as const, text: "hi" };
    const loud = projectSafeChatPublication(base);
    const quiet = projectSafeChatPublication({ ...base, silent: true });
    expect(loud).toEqual({ text: "hi" });
    expect(quiet).toEqual({ text: "hi", silent: true });
    expect(projectSafeChatPublication({ ...base, silent: false })).toEqual({ text: "hi" });
    expect([isSilentChatPublication(loud), isSilentChatPublication(quiet)]).toEqual([false, true]);
    expect(isSilentChatPublication({ text: "x", silent: "true" })).toBe(false);
    expect(isSilentChatPublication(null)).toBe(false);
  });
});
