import { createHmac } from "node:crypto";
import { and, eq, inArray, like, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { chatMessageLinks } from "@paperclipai/db";

import type { ChatSdkCallbackEvent } from "../../chat-sdk-runtime.js";

/**
 * Hand-off for Telegram updates that belong to another integration sharing the
 * bot (MER-2063). A bot can have only one webhook, so once Paperclip owns it,
 * replies to messages Paperclip never sent and buttons Paperclip never issued
 * would otherwise be swallowed. When an operator configures
 * PAPERCLIP_CHAT_TELEGRAM_FOREIGN_UPDATE_URL, such updates are POSTed there,
 * HMAC-signed with PAPERCLIP_CHAT_TELEGRAM_FOREIGN_UPDATE_SECRET, and Paperclip
 * does not process them. Without the setting nothing changes.
 */
export type TelegramForeignUpdateOptions = {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
};

type ForeignEvent = ChatSdkCallbackEvent<{ update: Record<string, unknown>; botUserId: string }>;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export function signForeignUpdate(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function createTelegramForeignUpdates(db: Db, options: TelegramForeignUpdateOptions = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  /** True when Paperclip itself published the replied-to bot message. */
  async function paperclipPublished(endpointId: string, chatId: string, messageId: string) {
    const [link] = await db
      .select({ id: chatMessageLinks.id })
      .from(chatMessageLinks)
      .where(
        and(
          eq(chatMessageLinks.endpointId, endpointId),
          inArray(chatMessageLinks.direction, ["outbound"]),
          or(
            eq(chatMessageLinks.providerMessageId, `${chatId}:${messageId}`),
            like(chatMessageLinks.providerMessageId, `${chatId}:%:${messageId}`),
          ),
        ),
      )
      .limit(1);
    return Boolean(link);
  }

  async function handleTelegramForeignUpdate(event: ForeignEvent): Promise<boolean> {
    const url = env.PAPERCLIP_CHAT_TELEGRAM_FOREIGN_UPDATE_URL?.trim();
    if (!url) return false;
    const { update, botUserId } = event.event;
    const callback = record(update.callback_query);
    if (!callback) {
      const message = record(update.message);
      const reply = record(message?.reply_to_message);
      const chat = record(reply?.chat) ?? record(message?.chat);
      if (!reply || !chat || reply.message_id === undefined) return false;
      if (await paperclipPublished(event.endpointId, String(chat.id), String(reply.message_id))) return false;
    }
    const body = JSON.stringify({ version: 1, provider: "telegram", endpointId: event.endpointId, botUserId, update });
    const secret = env.PAPERCLIP_CHAT_TELEGRAM_FOREIGN_UPDATE_SECRET ?? "";
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-paperclip-endpoint-id": event.endpointId,
        ...(secret ? { "x-paperclip-signature": signForeignUpdate(secret, body) } : {}),
      },
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    // A failed hand-off fails the webhook so Telegram redelivers the update;
    // it is never processed as Paperclip work instead.
    if (!response.ok) throw new Error(`Foreign Telegram update hand-off failed (${response.status})`);
    // The receiver may decline an update it does not own (a reply to an old
    // bot message that is not one of its notices): Paperclip then handles it
    // as an ordinary message, so nothing is lost at a cutover.
    if (response.headers?.get?.("x-paperclip-foreign-update") === "declined") return false;
    return true;
  }

  return { handleTelegramForeignUpdate };
}
