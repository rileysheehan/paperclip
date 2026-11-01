/**
 * MER-1791: Hermes's resume banner must not fail a successful run.
 *
 * On resuming a saved session in quiet mode, Hermes prints to stderr
 *   ↻ Resumed session <id> "<title>" (N user messages, M total messages)
 * and the title is the session's saved title, often generated from the task. The old stderr
 * scan (`/error|exception|traceback|failed/i` on every line) read a title such as
 * "Investigate Mercury Backups gateway shutdown error" as an execution error, returned it as
 * `errorMessage` with exit 0, and Paperclip recorded the run `failed / adapter_failed`.
 * Five Keely runs on MER-1789 (2026-11-01, d730cb33, 26845b12, 250a35a2, 80142651, dba13aa3)
 * were recorded that way; the first five cases replay their stderr byte for byte.
 *
 * Genuine errors must still fail: a traceback or error line beside the banner, a banner with
 * anything appended, a nonzero exit, and a timeout.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return { ...actual, runChildProcess: vi.fn() };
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

const ID = "local-896b748d21c084edbc5dadd274e1364527a4133223a88b7fa1b54114b140c8ae";
const TITLE = "Investigate Mercury Backups gateway shutdown error";
const EXIT_LINE = `\nsession_id: ${ID}\n`;
const banner = (title: string | null, users: number, total: number) =>
  `↻ Resumed session ${ID}${title === null ? "" : ` "${title}"`} ` +
  `(${users} user message${users === 1 ? "" : "s"}, ${total} total messages)\n`;

interface Child {
  stderr: string;
  exitCode?: number | null;
  timedOut?: boolean;
  signal?: string | null;
}

async function run({ stderr, exitCode = 0, timedOut = false, signal = null }: Child) {
  vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
    exitCode, signal, timedOut, stdout: "Done.\n", stderr, pid: null, startedAt: null,
  } as any);
  return execute({
    runId: "test-run-mer1791",
    agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_local", adapterConfig: {} },
    runtime: { sessionId: ID, sessionParams: { sessionId: ID }, sessionDisplayId: null, taskKey: null },
    config: { command: "/usr/bin/hermes", timeoutSec: 60, graceSec: 5, quiet: true },
    context: { issueId: "issue-1", wakeReason: "issue_commented", paperclipWake: null },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  } as any);
}

/**
 * The server's outcome rule for an adapter result (`services/heartbeat/run-completion.js` in
 * @paperclipai/server 2026.1023.0, lines 197-211), so each case states the run status it records.
 */
function outcome(r: Awaited<ReturnType<typeof execute>>): "timed_out" | "succeeded" | "failed" {
  if (r.timedOut) return "timed_out";
  if ((r.exitCode ?? 0) === 0 && !r.errorMessage && !r.signal) return "succeeded";
  return "failed";
}

describe("hermes-local resume banner is not an error (MER-1791)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["d730cb33", banner(TITLE, 2, 164)],
    ["26845b12", banner(TITLE, 2, 234)],
    ["250a35a2", banner(TITLE, 3, 240)],
    ["80142651", banner(TITLE, 4, 257)],
    ["dba13aa3", banner(TITLE, 5, 262)],
  ])("captured run %s: exit 0 with the banner succeeds and keeps its session", async (_run, b) => {
    const r = await run({ stderr: b + EXIT_LINE });
    expect(r.errorMessage).toBeUndefined();
    expect(outcome(r)).toBe("succeeded");
    expect(r.sessionParams).toEqual({ sessionId: ID });
    expect(r.resultJson).toMatchObject({ result: "Done.", session_id: ID });
  });

  it.each([
    ["failed", "Backup failed overnight"],
    ["exception", "Exception in the gateway"],
    ["traceback", "Read the traceback from the cron"],
    ["upper case", "ERROR: gateway FAILED"],
    ["quotes in the title", 'Why "error" shows in the "failed" column'],
    ["a 100-character title", "error ".repeat(16) + "fail"],
  ])("an error-word title (%s) does not fail the run", async (_label, title) => {
    const r = await run({ stderr: banner(title, 7, 40) + EXIT_LINE });
    expect(r.errorMessage).toBeUndefined();
    expect(outcome(r)).toBe("succeeded");
  });

  it("singular count, untitled banner and CRLF endings are the same banner", async () => {
    for (const stderr of [
      banner("error", 1, 2) + EXIT_LINE,
      banner(null, 3, 9) + EXIT_LINE,
      (banner("gateway error", 3, 9) + EXIT_LINE).replace(/\n/g, "\r\n"),
    ]) {
      const r = await run({ stderr });
      expect(r.errorMessage).toBeUndefined();
      expect(outcome(r)).toBe("succeeded");
    }
  });

  // ── Genuine failures still fail ─────────────────────────────────────────

  it("a traceback beside the banner still fails, and only the traceback is reported", async () => {
    const r = await run({
      stderr:
        banner(TITLE, 2, 164) +
        "Traceback (most recent call last):\n" +
        '  File "run_agent.py", line 10, in <module>\n' +
        "RuntimeError: provider connection reset\n" +
        EXIT_LINE,
    });
    expect(outcome(r)).toBe("failed");
    expect(r.errorMessage).toBe("Traceback (most recent call last):\nRuntimeError: provider connection reset");
  });

  it("a genuine error line without a banner still fails", async () => {
    const r = await run({ stderr: "Error: model call failed after 3 retries\n" + EXIT_LINE });
    expect(outcome(r)).toBe("failed");
    expect(r.errorMessage).toBe("Error: model call failed after 3 retries");
  });

  it.each([
    ["text appended after the counts", banner(TITLE, 2, 164).trimEnd() + " Traceback: boom\n"],
    ["an error glued on with no newline", banner(TITLE, 2, 164).trimEnd() + "RuntimeError: x\n"],
    ["a different prefix", `Resumed session ${ID} "${TITLE}" (2 user messages, 164 total messages)\n`],
    ["an indented copy (e.g. in a traceback)", `  ↻ Resumed session ${ID} "${TITLE}" (2 user messages, 164 total messages)\n`],
    ["missing counts", `↻ Resumed session ${ID} "${TITLE}"\n`],
    ["a session line with prose", `session_id: ${ID} failed to save\n`],
  ])("a near-miss of the banner (%s) is still read for error words", async (_label, line) => {
    const r = await run({ stderr: line + EXIT_LINE });
    expect(outcome(r)).toBe("failed");
    expect(r.errorMessage).toBe(line.trimEnd());
  });

  it("a nonzero exit with only the banner fails with the exit code, not the title", async () => {
    const r = await run({ stderr: banner(TITLE, 2, 164) + EXIT_LINE, exitCode: 2 });
    expect(outcome(r)).toBe("failed");
    expect(r.errorMessage).toBe("Hermes exited with code 2");
  });

  it("a nonzero exit with a clean stderr still fails", async () => {
    const r = await run({ stderr: EXIT_LINE, exitCode: 1 });
    expect(outcome(r)).toBe("failed");
    expect(r.errorMessage).toBe("Hermes exited with code 1");
  });

  it("a timeout with the banner is still a timeout", async () => {
    const r = await run({ stderr: banner(TITLE, 2, 164), exitCode: null, timedOut: true, signal: "SIGTERM" });
    expect(r.timedOut).toBe(true);
    expect(outcome(r)).toBe("timed_out");
  });

  it("a signal kill with the banner still fails", async () => {
    const r = await run({ stderr: banner(TITLE, 2, 164), exitCode: null, signal: "SIGKILL" });
    expect(outcome(r)).toBe("failed");
  });

  it("a session-id-only stderr stays clean", async () => {
    const r = await run({ stderr: EXIT_LINE });
    expect(r.errorMessage).toBeUndefined();
    expect(outcome(r)).toBe("succeeded");
  });
});
