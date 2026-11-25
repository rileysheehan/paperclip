import { AsyncLocalStorage } from "node:async_hooks";

/**
 * MER-2787: a Telegram publication that arrives without a sound.
 *
 * A conversation turn's post-answer notice (Hermes' "💾 Self-improvement review" learning summary, added by the
 * MER-2063 conversation-notice route) is worth seeing but answers nothing, so it must not ring like a new reply.
 * Its publication payload carries `silent: true`; the transport posts it inside `withSilentTelegramDelivery`, and
 * the endpoint's Telegram adapter adds Bot API `disable_notification: true` to each message it sends for that one
 * post. The message is still delivered and shown. Every other publication (answers, cards, approvals, progress) is
 * unchanged, and edits, chat actions and drafts are never touched (Telegram does not notify for them).
 */
const silentDelivery = new AsyncLocalStorage<true>();

/** Bot API methods that create a message and accept `disable_notification`. */
const SILENCEABLE_SEND_METHODS = new Set([
  "sendMessage",
  "sendRichMessage",
  "sendDocument",
  "sendPhoto",
  "sendAudio",
  "sendVideo",
  "sendVoice",
  "sendAnimation",
  "sendVideoNote",
  "sendMediaGroup",
]);

export function isSilentChatPublication(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null &&
    (payload as { silent?: unknown }).silent === true;
}

export function withSilentTelegramDelivery<T>(silent: boolean, run: () => Promise<T>): Promise<T> {
  return silent ? silentDelivery.run(true, run) : run();
}

export function silentTelegramSendPayload(method: string, payload: unknown): unknown {
  if (silentDelivery.getStore() !== true || !SILENCEABLE_SEND_METHODS.has(method)) return payload;
  if (payload instanceof FormData) {
    const copy = new FormData();
    for (const [key, value] of payload.entries()) copy.append(key, value);
    copy.set("disable_notification", "true");
    return copy;
  }
  if (typeof payload === "object" && payload !== null) {
    return { ...(payload as Record<string, unknown>), disable_notification: true };
  }
  return payload;
}

type TelegramFetch = (method: string, payload?: unknown, ...rest: unknown[]) => Promise<unknown>;

/**
 * Route every Bot API call of this adapter through `silentTelegramSendPayload`. Returns false, changing nothing,
 * when the adapter has no `telegramFetch` (another adapter build): the notice then rings as before, and the endpoint
 * itself is never refused over it.
 */
export function installSilentTelegramDelivery(adapter: object): boolean {
  const target = adapter as { telegramFetch?: TelegramFetch };
  if (typeof target.telegramFetch !== "function") return false;
  const telegramFetch = target.telegramFetch.bind(adapter);
  target.telegramFetch = (method, payload, ...rest) =>
    telegramFetch(method, silentTelegramSendPayload(method, payload), ...rest);
  return true;
}
