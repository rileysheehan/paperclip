import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

import { execute } from "./execute.js";

// MER-2063: a native Agent Chat turn tells the Hermes child so, so its memory
// provider labels the turn as the person's own messages rather than a board brief.
describe("PAPERCLIP_CONVERSATION_TURN (real capture process)", () => {
  let dir: string;
  let command: string;
  let capturePath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-hermes-conversation-"));
    command = path.join(dir, "hermes.cjs");
    capturePath = path.join(dir, "env.jsonl");
    await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(process.env.CAPTURE_PATH, JSON.stringify({
  turn: process.env.PAPERCLIP_CONVERSATION_TURN ?? null,
  runId: process.env.PAPERCLIP_RUN_ID ?? null,
}) + "\\n");
console.log("Fixture completed\\nsession_id: 20261111_230000_abcdef");
`, { mode: 0o700 });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  function context(conversationMode: unknown, env: Record<string, string> = {}): AdapterExecutionContext {
    return {
      runId: "run-synthetic",
      agent: {
        id: "agent-synthetic", companyId: "company-synthetic", name: "Hermes fixture",
        adapterType: "hermes_local", adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "task-synthetic" },
      config: {
        hermesCommand: command, provider: "openrouter", model: "fixture-model", cwd: dir,
        env: { CAPTURE_PATH: capturePath, ...env }, timeoutSec: 10, graceSec: 1,
      },
      context: {
        issueId: "task-synthetic",
        ...(conversationMode === undefined ? {} : { conversationMode }),
        paperclipWake: {
          reason: "issue_commented",
          issue: { id: "task-synthetic", title: "Synthetic task", status: "in_progress" },
          comments: [{ id: "comment-synthetic", body: "Synthetic message." }],
          commentWindow: { requestedCount: 1, includedCount: 1, missingCount: 0 },
          fallbackFetchNeeded: false,
        },
      },
      onLog: async () => {},
    } as AdapterExecutionContext;
  }

  async function captured() {
    return (await fs.readFile(capturePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  }

  it("is set on an Agent Chat turn", async () => {
    await execute(context(true));
    expect(await captured()).toEqual([{ turn: "1", runId: "run-synthetic" }]);
  });

  it.each([undefined, false, "true"])("is absent on a board run (conversationMode=%s)", async (mode) => {
    await execute(context(mode));
    expect((await captured())[0].turn).toBeNull();
  });

  it("is never taken from configured env", async () => {
    await execute(context(undefined, { PAPERCLIP_CONVERSATION_TURN: "1" }));
    expect((await captured())[0].turn).toBeNull();
  });
});
