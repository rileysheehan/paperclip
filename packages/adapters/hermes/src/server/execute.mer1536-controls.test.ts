/**
 * MER-1536: cost and token usage are never read from Hermes's text output.
 *
 * The cases below are the shapes a live instance booked as dollars with the old
 * `/(?:cost|spent)[:\s]*\$?([\d.]+)/i` parse (the first three replay retained run logs
 * byte for byte: $105, $44 and $20), plus ordinary "spent" text, percentages and timings.
 * Each must leave `costUsd`, `usage` and `resultJson.cost_usd` absent, so Paperclip records
 * the run as unpriced (missing), never as a reported amount and never as a reported $0.
 * The session id and the response must be unchanged by the fix.
 *
 * The one supported monetary receipt in this package is the Hermes gateway's structured
 * terminal payload (`cost_usd` / `usage`); it must still be booked.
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
import { mapFinalResultForTest } from "../gateway/server/execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";

const LOCAL_ID = "local-27b3a74b8c99275d81045aa3a8e75cfb4cc826a57dfc7dbe6d900f0ccfde1dff";
const EXIT_LINE = `\nsession_id: ${LOCAL_ID}\n`;

// Mercury runs every Hermes agent with `quiet: true` (-Q): the response on stdout, the exit line on stderr.
async function runQuiet(stdout: string, stderr = EXIT_LINE, quiet = true) {
  vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
    exitCode: 0, signal: null, timedOut: false, stdout, stderr, pid: null, startedAt: null,
  } as any);
  return execute({
    runId: "test-run-mer1536",
    agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: "/usr/bin/hermes", timeoutSec: 60, graceSec: 5, quiet },
    context: { issueId: "issue-1", wakeReason: "issue_commented", paperclipWake: null },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  } as any);
}

function expectNoMoney(result: Awaited<ReturnType<typeof execute>>) {
  expect(serverUtils.runChildProcess).toHaveBeenCalledTimes(1);
  expect(result.costUsd).toBeUndefined();
  expect(result.usage).toBeUndefined();
  expect(result.resultJson).not.toHaveProperty("cost_usd");
  expect(result.resultJson).not.toHaveProperty("usage");
}

describe("hermes-local never books prose as cost (MER-1536)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    // Retained live false positives (booked $105, $44, $20 on the old parse).
    ["a call count", "Before: used capture probe; after: direct supported read. Full-pass cost 105 model/145 tool/125 YNAB calls, 2464s wall."],
    ["an elapsed time", "- Cost: 44m26s elapsed, including 5m43s recorded access wait; 112 model calls."],
    ["a benefits cost-sharing percentage", "- PPO: covered in-network hospital and delivery services cost 20% after deductible, not 0%."],
    // Ordinary text.
    ["ordinary 'spent' text", "I spent 30-minute login windows on this before the read worked."],
    ["'spent' with a trailing period", "Nothing was spent."],
    ["a percentage saving", "The new route cost 15% fewer requests than the old one."],
    ["test timings", "38 tests passed; spent 12.4s in the suite. Cost: 3 retries."],
    ["a dollar amount the agent wrote", "Verification finished.\nTotal cost: $29\nCost: $0.42"],
    ["a token line the agent wrote", "tokens: 500 in, 200 out per frame"],
    // Live 2026-10-26, Marin's review run d3a43d9c: "cost." matched, parseFloat(".") is NaN and the
    // whole run was recorded adapter_failed (costUsd NaN failed Paperclip's result schema).
    ["a file name ending in cost.", "Ran src/server/execute.cost.test.ts — 22/22 passed."],
  ])("does not book cost or usage from %s", async (_shape, prose) => {
    const result = await runQuiet(`${prose}\n`);
    expectNoMoney(result);
    expect(result.sessionParams).toEqual({ sessionId: LOCAL_ID });
    expect(result.summary).toContain(prose.split("\n")[0]);
  });

  it("does not book cost from text after the exit line on stderr", async () => {
    const result = await runQuiet("Done.\n", `${EXIT_LINE}Cost: $7.50\nTokens: 1200 input, 340 output\n`);
    expectNoMoney(result);
    expect(result.sessionParams).toEqual({ sessionId: LOCAL_ID });
  });

  it("does not book cost in non-quiet mode either", async () => {
    const result = await runQuiet("Full-pass cost 105 model calls.\n", EXIT_LINE, false);
    expectNoMoney(result);
  });

  it("reports missing usage as missing, not zero, on an ordinary run", async () => {
    const result = await runQuiet("Done. Nothing to report.\n");
    expectNoMoney(result);
    // No key at all: Paperclip's ledger then marks the run unpriced (resolveLedgerCostStatus),
    // which is different from an explicitly reported $0 receipt.
    // No money keys; the completed answer is also carried as the adapter final (MER-2063).
    expect(Object.keys(result.resultJson ?? {}).sort()).toEqual(["finalResponse", "result", "session_id"]);
    expect(result.resultJson).toMatchObject({ result: "Done. Nothing to report.", session_id: LOCAL_ID });
  });
});

describe("structured gateway receipts are still booked (MER-1536 positive control)", () => {
  const base = { outputChunks: [] as string[], sessionKey: "session-key", strategy: "issue" as const };

  it("books cost_usd and usage from the gateway's terminal payload", () => {
    const result = mapFinalResultForTest({
      ...base,
      terminal: {
        runId: "run-1",
        status: "completed",
        payload: { status: "completed", output: "Done.", cost_usd: 0.42, usage: { input_tokens: 1200, output_tokens: 340 } },
      },
    });
    expect(result.costUsd).toBe(0.42);
    expect(result.usage).toEqual({ inputTokens: 1200, outputTokens: 340 });
    expect((result.resultJson as Record<string, unknown>).cost_usd).toBe(0.42);
  });

  it("books an explicitly reported zero as zero", () => {
    const result = mapFinalResultForTest({
      ...base,
      terminal: { runId: "run-2", status: "completed", payload: { status: "completed", output: "Done.", cost_usd: 0 } },
    });
    expect(result.costUsd).toBe(0);
  });

  it("does not book prose in the gateway's output text", () => {
    const result = mapFinalResultForTest({
      ...base,
      terminal: { runId: "run-3", status: "completed", payload: { status: "completed", output: "Total cost: $29. Cost: 44m26s elapsed." } },
    });
    expect(result.costUsd).toBeUndefined();
    expect((result.resultJson as Record<string, unknown>).cost_usd).toBeNull();
  });
});
