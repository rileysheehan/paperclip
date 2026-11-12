import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inboundVoiceCommentText, transcribeInboundVoice } from "../services/chat-channels/inbound/voice-transcription.js";

// MER-2063 phase 3: a Telegram voice note becomes words before it becomes a comment.
describe("transcribeInboundVoice", () => {
  let dir: string;
  let script: string;
  const audio = (bytes = Buffer.from("OggS fake")) => ({ type: "audio", mimeType: "audio/ogg", fetchData: async () => bytes });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "voice-test-"));
    script = path.join(dir, "transcribe.sh");
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  async function command(body: string) {
    await writeFile(script, `#!/bin/sh\n${body}\n`);
    await chmod(script, 0o755);
    return { PAPERCLIP_CHAT_TRANSCRIBE_COMMAND: script } as NodeJS.ProcessEnv;
  }

  it("does nothing when the command is not configured", async () => {
    expect(await transcribeInboundVoice({ provider: "telegram", text: "", attachments: [audio()], env: {} })).toBeNull();
  });

  it("does nothing for a message with text, another provider, or no audio", async () => {
    const env = await command('echo "words"');
    expect(await transcribeInboundVoice({ provider: "telegram", text: "typed", attachments: [audio()], env })).toBeNull();
    expect(await transcribeInboundVoice({ provider: "slack", text: "", attachments: [audio()], env })).toBeNull();
    expect(await transcribeInboundVoice({ provider: "telegram", text: "", attachments: [{ type: "image", mimeType: "image/jpeg", fetchData: async () => Buffer.from("x") }], env })).toBeNull();
  });

  it("returns the words the command prints, given the audio file", async () => {
    const env = await command('test -s "$1" && printf "  Check the tunnel tonight.\\n"');
    const r = await transcribeInboundVoice({ provider: "telegram", text: "", attachments: [audio()], env });
    expect(r).toEqual({ kind: "words", text: "Check the tunnel tonight." });
    expect(inboundVoiceCommentText(r!)).toBe("🎙️ Check the tunnel tonight.");
  });

  it("reports silence (exit 3) and failure (any other exit, empty output, a timeout) without throwing", async () => {
    let env = await command("exit 3");
    expect(await transcribeInboundVoice({ provider: "telegram", text: "", attachments: [audio()], env })).toEqual({ kind: "empty" });
    env = await command("echo nope >&2; exit 1");
    expect(await transcribeInboundVoice({ provider: "telegram", text: "", attachments: [audio()], env })).toEqual({ kind: "failed" });
    env = await command("exit 0");
    expect(await transcribeInboundVoice({ provider: "telegram", text: "", attachments: [audio()], env })).toEqual({ kind: "failed" });
    env = await command("sleep 5; echo late");
    expect(await transcribeInboundVoice({ provider: "telegram", text: "", attachments: [audio()], env, timeoutMs: 300 })).toEqual({ kind: "failed" });
    expect(inboundVoiceCommentText({ kind: "failed" })).toMatch(/could not be transcribed/);
  });

  it("fails closed on a download error or an empty file", async () => {
    const env = await command('echo "words"');
    const broken = { type: "audio", mimeType: "audio/ogg", fetchData: async () => { throw new Error("404"); } };
    expect(await transcribeInboundVoice({ provider: "telegram", text: "", attachments: [broken], env })).toEqual({ kind: "failed" });
    expect(await transcribeInboundVoice({ provider: "telegram", text: "", attachments: [audio(Buffer.alloc(0))], env })).toEqual({ kind: "failed" });
  });
});
