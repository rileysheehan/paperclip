import { describe, expect, it, vi } from "vitest";
import { createTelegramForeignUpdates, signForeignUpdate } from "./foreign-updates.js";
import { isPossiblyForeignTelegramUpdate } from "../../chat-sdk-runtime.js";

const BOT = "7000000001";

function fakeDb(linked: boolean) {
  const chain: any = {
    select: () => chain, from: () => chain, where: () => chain,
    limit: async () => (linked ? [{ id: "link-1" }] : []),
  };
  return chain;
}

const reply = (messageId: number) => ({
  update_id: 1,
  message: { message_id: 50, chat: { id: 5550001, type: "private" }, text: "yes",
    reply_to_message: { message_id: messageId, chat: { id: 5550001 }, from: { id: Number(BOT), is_bot: true } } },
});
const tap = (data: string) => ({ update_id: 2, callback_query: { id: "cb1", data, message: { message_id: 9, chat: { id: 5550001 } } } });
const event = (update: Record<string, unknown>) => ({ provider: "telegram" as const, endpointId: "ep-1", event: { update, botUserId: BOT } });

describe("isPossiblyForeignTelegramUpdate", () => {
  it("flags non-Paperclip callback data and replies to the bot's own messages only", () => {
    expect(isPossiblyForeignTelegramUpdate(tap("mcb:a:abc123"), BOT)).toBe(true);
    expect(isPossiblyForeignTelegramUpdate(tap('chat:{"a":"pcq:xyz"}'), BOT)).toBe(false);
    expect(isPossiblyForeignTelegramUpdate(tap("pcq:unavailable"), BOT)).toBe(false);
    expect(isPossiblyForeignTelegramUpdate(reply(284), BOT)).toBe(true);
    expect(isPossiblyForeignTelegramUpdate({ update_id: 3, message: { message_id: 1, chat: { id: 1 }, text: "hi" } }, BOT)).toBe(false);
    expect(isPossiblyForeignTelegramUpdate({ update_id: 4, message: { message_id: 1, chat: { id: 1 }, text: "hi",
      reply_to_message: { message_id: 7, from: { id: 42, is_bot: false } } } }, BOT)).toBe(false);
  });
});

describe("handleTelegramForeignUpdate", () => {
  const env = { PAPERCLIP_CHAT_TELEGRAM_FOREIGN_UPDATE_URL: "http://127.0.0.1:9/hook", PAPERCLIP_CHAT_TELEGRAM_FOREIGN_UPDATE_SECRET: "s3cret" };

  it("does nothing without an operator-configured destination", async () => {
    const fetchImpl = vi.fn();
    const { handleTelegramForeignUpdate } = createTelegramForeignUpdates(fakeDb(false), { env: {}, fetchImpl });
    expect(await handleTelegramForeignUpdate(event(tap("mcb:a:1")))).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("hands off a foreign button tap with a verifiable signature", async () => {
    const fetchImpl = vi.fn(async () => new Response("ok", { status: 200 }));
    const { handleTelegramForeignUpdate } = createTelegramForeignUpdates(fakeDb(false), { env, fetchImpl });
    expect(await handleTelegramForeignUpdate(event(tap("mcb:a:1")))).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as any;
    expect(url).toBe(env.PAPERCLIP_CHAT_TELEGRAM_FOREIGN_UPDATE_URL);
    expect(init.headers["x-paperclip-signature"]).toBe(signForeignUpdate("s3cret", init.body));
    expect(JSON.parse(init.body)).toMatchObject({ version: 1, endpointId: "ep-1", update: { callback_query: { data: "mcb:a:1" } } });
  });

  it("hands off a reply to a message Paperclip never sent, keeps replies to its own", async () => {
    const fetchImpl = vi.fn(async () => new Response("ok", { status: 200 }));
    expect(await createTelegramForeignUpdates(fakeDb(false), { env, fetchImpl }).handleTelegramForeignUpdate(event(reply(284)))).toBe(true);
    expect(await createTelegramForeignUpdates(fakeDb(true), { env, fetchImpl }).handleTelegramForeignUpdate(event(reply(290)))).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fails loudly (so Telegram redelivers) when the destination refuses", async () => {
    const fetchImpl = vi.fn(async () => new Response("no", { status: 503 }));
    const { handleTelegramForeignUpdate } = createTelegramForeignUpdates(fakeDb(false), { env, fetchImpl });
    await expect(handleTelegramForeignUpdate(event(tap("mcb:a:1")))).rejects.toThrow(/hand-off failed/);
  });

  it("lets Paperclip handle an update the receiver declines (MER-2063 phase 3)", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 200, headers: { "x-paperclip-foreign-update": "declined" } }));
    const { handleTelegramForeignUpdate } = createTelegramForeignUpdates(fakeDb(false), { env, fetchImpl });
    expect(await handleTelegramForeignUpdate(event(reply(284)))).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
