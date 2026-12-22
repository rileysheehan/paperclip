/**
 * MER-3243: a resume Hermes refuses for a changed launch flag must not be retried as the same resume.
 *
 * On MER-3241 (2026-12-15) Keely's saved session had launched on the fallback model while Claude's
 * sign-in was broken. The next wake asked for `-m claude-opus-5-5`, and Hermes refused the resume
 * (exit 2, before any model work). The adapter returned no session change, so Paperclip kept the
 * session and its two automatic retries replayed the identical refusal (runs cfc94b18, 94065e8a,
 * 82e46dfa). The first case replays that stderr byte for byte.
 *
 * Expected: the refused run still fails, but the saved session is cleared, so the next run starts
 * fresh with the configured model and the fresh-session handoff. A compatible resume, an ordinary
 * failure and a refusal Hermes did not actually finish keep the session, as before.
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

const OLD = "local-74594ae1dd71d078a2499fe3c2681d9b5e2de04dbac820b85d9542f7abf25136";
const NEW = "local-a6b0366aac7d89144abc94e6ff245cc3783cd4b8adf0f515651a1ccefebce379";
const MODEL = "claude-opus-5-5";
const REFUSAL =
  "Error: Resume retains gateway session policy; creation overrides are unsupported on resume. " +
  "-m/--model differs from this session's launch: resume without it and use /model after resuming to switch.\n";
const TASK = "## Task\nMER-3241 Restore Claude sign-in for Model Watch";
const HANDOFF = "## Fresh session handoff\nLatest comment: Riley asked for the Claude lane to be checked.";

interface Child {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  signal?: string | null;
}

/** One adapter run. `session` is what the server passes from agent_task_sessions (null = fresh). */
async function run(session: string | null, child: Child, context: Record<string, unknown> = {}) {
  vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
    exitCode: child.exitCode ?? 0,
    signal: child.signal ?? null,
    timedOut: child.timedOut ?? false,
    stdout: child.stdout ?? "",
    stderr: child.stderr ?? "",
    pid: null,
    startedAt: null,
  } as any);
  const result = await execute({
    runId: "test-run-mer3243",
    agent: { id: "agent-1", companyId: "company-1", name: "Keely", adapterType: "hermes_local", adapterConfig: {} },
    runtime: session
      ? { sessionId: session, sessionParams: { sessionId: session }, sessionDisplayId: null, taskKey: "issue-1" }
      : { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "issue-1" },
    config: { command: "/usr/bin/hermes", model: MODEL, provider: "anthropic", timeoutSec: 60, graceSec: 5, quiet: true },
    context: { issueId: "issue-1", wakeReason: "issue_commented", paperclipWake: null, ...context },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  } as any);
  const calls = vi.mocked(serverUtils.runChildProcess).mock.calls;
  const args = calls[calls.length - 1]![2] as string[];
  return { result, args };
}

/** The server's run outcome for an adapter result (heartbeat/run-completion). */
function outcome(r: Awaited<ReturnType<typeof execute>>): "timed_out" | "succeeded" | "failed" {
  if (r.timedOut) return "timed_out";
  if ((r.exitCode ?? 0) === 0 && !r.errorMessage && !r.signal) return "succeeded";
  return "failed";
}

/**
 * The session the next run receives, as the server derives it from this result
 * (heartbeat/run-state resolveNextSessionState for hermes_local, which does not
 * require canonical ids): cleared, replaced, or the previous one kept.
 */
function nextSession(previous: string | null, r: Awaited<ReturnType<typeof execute>>): string | null {
  if (r.clearSession) return null;
  if (r.sessionParams !== undefined) return (r.sessionParams as { sessionId?: string } | null)?.sessionId ?? null;
  return previous;
}

const flag = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

describe("hermes-local refused resume is not retried as the same resume (MER-3243)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("a model-change refusal fails the run and clears the saved session", async () => {
    const { result, args } = await run(OLD, { exitCode: 2, stderr: REFUSAL });
    expect(flag(args, "--resume")).toBe(OLD);
    expect(flag(args, "-m")).toBe(MODEL);
    expect(outcome(result)).toBe("failed");
    expect(result.clearSession).toBe(true);
    expect(result.sessionParams).toBeUndefined();
    expect(nextSession(OLD, result)).toBeNull();
  });

  it("the next run starts fresh with the intended model and the issue context, then saves its own session", async () => {
    const refused = await run(OLD, { exitCode: 2, stderr: REFUSAL });
    const session = nextSession(OLD, refused.result);
    // After the clear the server finds no previous session and adds the fresh-session handoff.
    const { result, args } = await run(
      session,
      { exitCode: 0, stdout: `Closed MER-3241.\n\nsession_id: ${NEW}\n`, stderr: `\nsession_id: ${NEW}\n` },
      { paperclipTaskMarkdown: TASK, paperclipFreshSessionHandoffMarkdown: HANDOFF },
    );
    expect(args).not.toContain("--resume");
    expect(flag(args, "-m")).toBe(MODEL);
    const prompt = flag(args, "-q")!;
    expect(prompt).toContain(TASK);
    expect(prompt).toContain(HANDOFF);
    expect(outcome(result)).toBe("succeeded");
    expect(result.clearSession).toBeFalsy();
    expect(nextSession(session, result)).toBe(NEW);
  });

  it("the retry chain never replays the refused resume", async () => {
    // Initial run plus the server's two bounded retries, each fed the session the previous left.
    let session: string | null = OLD;
    const resumed: (string | undefined)[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const child: Child = session
        ? { exitCode: 2, stderr: REFUSAL }
        : { exitCode: 0, stdout: `Done.\n\nsession_id: ${NEW}\n` };
      const { result, args } = await run(session, child);
      resumed.push(flag(args, "--resume"));
      session = nextSession(session, result);
      if (outcome(result) === "succeeded") break;
    }
    expect(resumed).toEqual([OLD, undefined]);
    expect(session).toBe(NEW);
  });

  it("a compatible session still resumes and is kept", async () => {
    const { result, args } = await run(OLD, {
      exitCode: 0,
      stdout: `Done.\n\nsession_id: ${OLD}\n`,
      stderr: `↻ Resumed session ${OLD} "Restore Claude sign-in" (3 user messages, 48 total messages)\n`,
    });
    expect(flag(args, "--resume")).toBe(OLD);
    expect(flag(args, "-m")).toBe(MODEL);
    expect(outcome(result)).toBe("succeeded");
    expect(result.clearSession).toBeFalsy();
    expect(nextSession(OLD, result)).toBe(OLD);
  });

  it.each([
    ["a provider outage on resume (exit 1)", { exitCode: 1, stderr: "Error: 529 Overloaded: the API is temporarily overloaded\n" }],
    ["a different usage error (exit 2)", { exitCode: 2, stderr: "hermes chat: error: unrecognized arguments: --frobnicate\n" }],
    ["the refusal text with another exit code", { exitCode: 1, stderr: REFUSAL }],
    ["the refusal text in a run that timed out", { exitCode: null, timedOut: true, stderr: REFUSAL }],
    ["the refusal text in a run that was signalled", { exitCode: null, signal: "SIGTERM", stderr: REFUSAL }],
    ["the refusal text only inside the agent's reply", { exitCode: 2, stdout: `I saw "${REFUSAL.trim()}" in a log.\n`, stderr: "Error: boom\n" }],
  ] as [string, Child][])("%s keeps the session for the normal retry path", async (_name, child) => {
    const { result, args } = await run(OLD, child);
    expect(flag(args, "--resume")).toBe(OLD);
    expect(outcome(result)).not.toBe("succeeded");
    expect(result.clearSession).toBeFalsy();
    expect(nextSession(OLD, result)).toBe(OLD);
  });

  it("a fresh run that Hermes refuses has no saved session to clear", async () => {
    const { result, args } = await run(null, { exitCode: 2, stderr: REFUSAL });
    expect(args).not.toContain("--resume");
    expect(outcome(result)).toBe("failed");
    expect(result.clearSession).toBeFalsy();
  });
});
