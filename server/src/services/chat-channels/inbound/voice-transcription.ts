import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Speech-to-text for an inbound Telegram voice note (MER-2063 phase 3).
 *
 * When `PAPERCLIP_CHAT_TRANSCRIBE_COMMAND` names an executable, a Telegram
 * message with no text and an audio attachment is transcribed before it becomes
 * a comment: the command gets the audio file path as its only argument and
 * prints the words on stdout (exit 0), exits 3 when it heard no words, and
 * anything else is a failure. The attachment is stored either way; only the
 * comment's words change. Unset, nothing changes.
 */
export type InboundVoiceResult =
  | { kind: "words"; text: string }
  | { kind: "empty" }
  | { kind: "failed" };

type AudioLike = { type?: string; mimeType?: string; fetchData?: () => Promise<Buffer | Uint8Array> };

const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 8000;

export async function transcribeInboundVoice(input: {
  provider: string;
  text: string | null | undefined;
  attachments: readonly AudioLike[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<InboundVoiceResult | null> {
  const command = (input.env ?? process.env).PAPERCLIP_CHAT_TRANSCRIBE_COMMAND?.trim();
  if (!command || input.provider !== "telegram" || (input.text ?? "").trim()) return null;
  const audio = input.attachments.find((a) => a.type === "audio" || (a.mimeType ?? "").startsWith("audio/"));
  if (!audio?.fetchData) return null;
  let dir: string | null = null;
  try {
    const data = Buffer.from(await audio.fetchData());
    if (data.length === 0 || data.length > MAX_AUDIO_BYTES) return { kind: "failed" };
    dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-voice-"));
    const file = path.join(dir, (audio.mimeType ?? "").includes("mpeg") ? "voice.mp3" : "voice.ogg");
    await writeFile(file, data, { mode: 0o600 });
    const outcome = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      execFile(command, [file], { timeout: input.timeoutMs ?? 90_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : null) : 0;
        resolve({ code, stdout: String(stdout ?? "") });
      });
    });
    if (outcome.code === 3) return { kind: "empty" };
    const words = outcome.stdout.trim();
    if (outcome.code !== 0 || !words) return { kind: "failed" };
    return { kind: "words", text: words.slice(0, MAX_TRANSCRIPT_CHARS) };
  } catch {
    return { kind: "failed" };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The comment's words for a transcribed (or untranscribable) voice note. */
export function inboundVoiceCommentText(result: InboundVoiceResult): string {
  if (result.kind === "words") return `🎙️ ${result.text}`;
  if (result.kind === "empty") return "Sent a voice note, but no words were heard in it.";
  return "Sent a voice note. It could not be transcribed; it is attached here.";
}
