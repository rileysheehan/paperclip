/**
 * MER-2063: the hermes_local adapter must hand the server its complete final
 * answer (chat replies were cut at the 2,000-character display summary), and
 * must never offer a failed run's partial stdout as an answer.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const child = vi.hoisted(() => ({
  next: { exitCode: 0 as number | null, signal: null as string | null, timedOut: false, stdout: "", stderr: "" },
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return { ...actual, runChildProcess: vi.fn(async () => ({ ...child.next })) };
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

function ctx() {
  return {
    runId: "run-final-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: "/usr/bin/hermes", timeoutSec: 60, graceSec: 5, quiet: true },
    context: { issueId: "issue-1", wakeReason: "manual", paperclipWake: null },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  } as any;
}

const LONG = `${"A long, substantive answer paragraph. ".repeat(140)}END-OF-LONG`;
const SESSION = "session_id: 20261108_105500_abcd";

describe("hermes_local final response", () => {
  beforeEach(() => vi.clearAllMocks());

  it("marks the complete answer final, so the presented reply is not cut at 2,000 characters", async () => {
    child.next = { exitCode: 0, signal: null, timedOut: false, stdout: `${LONG}\n\n${SESSION}\n`, stderr: "" };
    const out = await execute(ctx());
    expect(LONG.length).toBeGreaterThan(5000);
    expect(out.summary?.length).toBe(2000); // the display summary stays bounded
    expect(out.resultJson?.finalResponse).toEqual({ disposition: "final", text: LONG });
  });

  it("marks a crashed run's stdout partial instead of offering it as the answer", async () => {
    child.next = { exitCode: 1, signal: null, timedOut: false, stdout: "partial output before crash\n", stderr: "" };
    const out = await execute(ctx());
    expect(out.errorMessage).toBeTruthy();
    expect(out.summary).toBe("partial output before crash"); // failed work stays visible on the run
    expect(out.resultJson?.finalResponse).toBeUndefined();
    expect(out.resultJson?.result).toBe("");
    expect(out.resultJson?.partialOutput).toBe("partial output before crash");
  });

  it("treats a timed-out run as unfinished too", async () => {
    child.next = { exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "halfway there\n", stderr: "" };
    const out = await execute(ctx());
    expect(out.resultJson?.finalResponse).toBeUndefined();
    expect(out.resultJson?.partialOutput).toBe("halfway there");
  });
});
