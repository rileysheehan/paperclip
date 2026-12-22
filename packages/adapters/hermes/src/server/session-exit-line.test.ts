/**
 * MER-1140: the Hermes session id this run used comes from Hermes's own stderr exit line
 * ("\nsession_id: <id>"), never from prose or a quoted id in the agent's response.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    })),
  };
});

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => ""),
  writeFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
  stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => false })),
}));

import { execute } from "./execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";

const LOCAL_ID = "local-27b3a74b8c99275d81045aa3a8e75cfb4cc826a57dfc7dbe6d900f0ccfde1dff";
const OTHER_LOCAL_ID = "local-29f8a539caf8d2e8ddba231e92795da907e7e584348ebbe8a6ac23665a19891f";

function ctxWith(sessionParams: Record<string, unknown> | null = null) {
  return {
    runId: "test-run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Hermes",
      adapterType: "hermes_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams,
      sessionDisplayId: null,
      taskKey: null,
    },
    config: { command: "/usr/bin/hermes", timeoutSec: 60, graceSec: 5 },
    context: { issueId: "issue-1", wakeReason: "issue_commented", paperclipWake: null },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  };
}

function childResult(stdout: string, stderr: string) {
  return { exitCode: 0, signal: null, timedOut: false, stdout, stderr, pid: null, startedAt: null };
}

describe("hermes-local session id from the exit line (MER-1140)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("takes the canonical local session id from the stderr exit line in non-quiet mode", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce(
      childResult("Done. I checked that the session id matches.\n", `\u21bb working\n\nsession_id: ${LOCAL_ID}\n`),
    );
    const result = await execute(ctxWith() as any);
    expect(result.sessionParams).toEqual({ sessionId: LOCAL_ID });
    expect((result.resultJson as Record<string, unknown>).session_id).toBe(LOCAL_ID);
  });

  it("ignores another session's id quoted in the response", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce(
      childResult(`Its saved session id ${OTHER_LOCAL_ID} was null.\nsession_id: ${OTHER_LOCAL_ID}\n`, `\nsession_id: ${LOCAL_ID}\n`),
    );
    const result = await execute(ctxWith() as any);
    expect(result.sessionParams).toEqual({ sessionId: LOCAL_ID });
  });

  it("uses the last exit line when stderr holds more than one", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce(
      childResult("ok\n", `session_id: ${OTHER_LOCAL_ID}\nCompressed; continuing.\n\nsession_id: ${LOCAL_ID}\r\n`),
    );
    const result = await execute(ctxWith() as any);
    expect(result.sessionParams).toEqual({ sessionId: LOCAL_ID });
  });

  it("does not take a mid-line mention in stderr as the exit line", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce(
      childResult("ok\n", `warning: stale session_id: ${OTHER_LOCAL_ID}\n\nsession_id: ${LOCAL_ID}\n`),
    );
    const result = await execute(ctxWith() as any);
    expect(result.sessionParams).toEqual({ sessionId: LOCAL_ID });
  });

  it("keeps the legacy fallback when Hermes printed no exit line", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce(
      childResult("response\n", "Session saved: 20260601_141558_c861e4\n"),
    );
    const result = await execute(ctxWith() as any);
    expect(result.sessionParams).toEqual({ sessionId: "20260601_141558_c861e4" });
  });

  it("passes a saved local session id to --resume", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce(childResult("ok\n", `\nsession_id: ${LOCAL_ID}\n`));
    await execute(ctxWith({ sessionId: LOCAL_ID }) as any);
    const args = vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)![2] as string[];
    const at = args.indexOf("--resume");
    expect(at).toBeGreaterThan(-1);
    expect(args[at + 1]).toBe(LOCAL_ID);
  });
});
