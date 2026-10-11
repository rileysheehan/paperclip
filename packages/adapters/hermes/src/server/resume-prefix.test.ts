/**
 * MER-646: the adapter offers Hermes the exact instruction block it prepends, only on an ordinary resumed task
 * wake, and never changes the prompt itself.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const INSTRUCTIONS = "# Keely\nKeep every approval gate. Riley’s go first. ✅ 🚀\n" + "Rule. ".repeat(200);

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" })),
  };
});
vi.mock("node:fs/promises", () => ({
  default: {
    readFile: vi.fn(async () => INSTRUCTIONS),
    writeFile: vi.fn(async () => undefined), mkdir: vi.fn(async () => undefined), rm: vi.fn(async () => undefined),
    access: vi.fn(async () => undefined), readdir: vi.fn(async () => []),
    stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => false })),
  },
  readFile: vi.fn(async () => INSTRUCTIONS),
  writeFile: vi.fn(async () => undefined), mkdir: vi.fn(async () => undefined), rm: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined), readdir: vi.fn(async () => []),
  stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => false })),
}));

import * as serverUtils from "@paperclipai/adapter-utils/server-utils";
import {
  execute,
  RESUME_PREFIX_CHARS_ENV,
  RESUME_PREFIX_SHA256_ENV,
  resumedInstructionsOptIn,
} from "./execute.js";

const SHA = createHash("sha256").update(INSTRUCTIONS, "utf8").digest("hex");
const CODE_POINTS = Array.from(INSTRUCTIONS).length;

function ctx(context: Record<string, unknown> = {}, sessionId: string | null = "20261010_120000_abcdef",
  config: Record<string, unknown> = {}) {
  return {
    runId: "run-2",
    agent: { id: "agent-1", companyId: "company-1", name: "Keely", adapterType: "hermes_local", adapterConfig: {} },
    runtime: { sessionId, sessionParams: sessionId ? { sessionId } : null, sessionDisplayId: null, taskKey: null },
    config: { hermesCommand: "/usr/bin/hermes", timeoutSec: 60, graceSec: 5, persistSession: true,
      instructionsFilePath: "/runs/run-2/live/AGENTS.md", env: { [RESUME_PREFIX_SHA256_ENV]: "stale", [RESUME_PREFIX_CHARS_ENV]: "9" },
      ...config },
    context: { issueId: "issue-1", wakeReason: "issue_commented", paperclipWake: null, ...context },
    onLog: vi.fn(async () => undefined), onMeta: vi.fn(async () => undefined), onSpawn: vi.fn(async () => undefined),
  };
}

async function launch(c: ReturnType<typeof ctx>) {
  await execute(c as any);
  const call = vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)!;
  const args = call[2] as string[];
  return { env: (call[3] as { env: Record<string, string> }).env, prompt: args[args.indexOf("-q") + 1] };
}

describe("resumed-session instruction reference (MER-646)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("offers the exact block on an ordinary resumed wake and leaves the prompt unchanged", async () => {
    const { env, prompt } = await launch(ctx());
    expect(env[RESUME_PREFIX_SHA256_ENV]).toBe(SHA);
    expect(env[RESUME_PREFIX_CHARS_ENV]).toBe(String(CODE_POINTS));
    expect(CODE_POINTS).toBeLessThan(INSTRUCTIONS.length); // the emoji are counted once, as Python does
    expect(prompt.startsWith(INSTRUCTIONS + "\nThe above agent instructions were loaded from /runs/run-2/live/AGENTS.md.")).toBe(true);
    const fresh = await launch(ctx({}, null));
    expect(fresh.prompt).toBe(prompt);
  });

  it.each<[string, Record<string, unknown>, string | null, Record<string, unknown>]>([
    ["a fresh session", {}, null, {}],
    ["persistSession off", {}, "s", { persistSession: false }],
    ["an assignment", { wakeReason: "issue_assigned" }, "s", {}],
    ["a reassignment", { wakeReason: "issue_reassigned" }, "s", {}],
    ["an interrupted or handed-off continuation", { executionContinuation: { interruptedRunId: "r0" } }, "s", {}],
    ["an explicit user continuation", { explicitUserContinuation: { previousRunId: "r0" } }, "s", {}],
    ["a retry", { retryOfRunId: "r0" }, "s", {}],
    ["a forced fresh session", { forceFreshSession: true }, "s", {}],
    ["a chat conversation", { conversationMode: true }, "s", {}],
    ["a recovery wake", { paperclipWake: { reason: "issue_recovery", recovery: { cause: "process_lost" } } }, "s", {}],
    ["no instructions file", {}, "s", { instructionsFilePath: undefined }],
  ])("never offers it for %s, and drops an inherited copy", async (name, context, session, config) => {
    if (name === "a recovery wake") expect(serverUtils.isPaperclipRecoveryWakePayload(context.paperclipWake)).toBe(true);
    const { env } = await launch(ctx(context, session, config));
    expect(env).not.toHaveProperty(RESUME_PREFIX_SHA256_ENV);
    expect(env).not.toHaveProperty(RESUME_PREFIX_CHARS_ENV);
  });

  it("is a pure function of its inputs", () => {
    expect(resumedInstructionsOptIn({ instructionsContent: "", prevSessionId: "s", persistSession: true, context: {} })).toBeNull();
    expect(resumedInstructionsOptIn({ instructionsContent: "x", prevSessionId: "s", persistSession: true, context: {} }))
      .toEqual({ sha256: createHash("sha256").update("x").digest("hex"), chars: 1 });
  });
});
