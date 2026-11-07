/**
 * MER-806 regression for the ordinary Claude CLI launch after the shared
 * helper change: server-only authority stays out of the launched child (now
 * also when bound in config), while the run bearer and provider inputs arrive.
 * Harmless synthetic sentinels only; the fake CLI records names/booleans.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execute } from "@paperclipai/adapter-claude-local/server";

const SERVER_ONLY = [
  "PAPERCLIP_AGENT_JWT_SECRET",
  "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET",
  "PAPERCLIP_DECISION_SIGNING_SECRET",
  "PAPERCLIP_WORKSPACE_HANDOFF_SECRET",
  "BETTER_AUTH_SECRET",
  "PAPERCLIP_SECRETS_MASTER_KEY",
  "PAPERCLIP_SECRETS_MASTER_KEY_FILE",
  "PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN",
  "PAPERCLIP_DEV_SERVER_STATUS_TOKEN",
  "PAPERCLIP_TOOL_OAUTH_CLIENT_SECRET",
  "PAPERCLIP_TELEMETRY_BACKEND_TOKEN",
  "PAPERCLIP_FEEDBACK_EXPORT_BACKEND_TOKEN",
] as const;

const SAVED_NAMES = [...SERVER_ONLY, "PAPERCLIP_API_KEY", "HOME", "PATH"];

describe("claude_local CLI launch withholds server-only authority (MER-806)", () => {
  const saved: Record<string, string | undefined> = {};
  let root = "";

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "mer806-claude-"));
    for (const name of SAVED_NAMES) saved[name] = process.env[name];
    for (const name of SERVER_ONLY) {
      process.env[name] = `synthetic-mer806-server-parent-${name.toLowerCase()}`;
    }
    process.env.PAPERCLIP_API_KEY = "synthetic-mer806-parent-bearer";
  });

  afterEach(async () => {
    for (const name of SAVED_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  it("inherited and configured copies are absent; the run bearer and provider inputs arrive", async () => {
    const workspace = path.join(root, "workspace");
    const binDir = path.join(root, "bin");
    const commandPath = path.join(binDir, "claude");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      commandPath,
      `#!${process.execPath}
const fs = require("node:fs");
const serverOnly = ${JSON.stringify(SERVER_ONLY)};
const env = process.env;
const leaks = () => ({
  present: Object.keys(env).filter((k) => serverOnly.includes(k.toUpperCase())),
  leakedValueCount: Object.values(env).filter((v) => typeof v === "string" && v.includes("synthetic-mer806-server")).length,
});
if (process.argv.includes("--version")) {
  // 2026.1106.0 probes the CLI version before the run (claude-opus-5-5 needs >= 2.1.280).
  fs.writeFileSync(env.MER806_CAPTURE_PATH + ".version", JSON.stringify(leaks()));
  console.log("2.1.999 (Claude Code)");
  process.exit(0);
}
fs.readFileSync(0, "utf8");
fs.writeFileSync(env.MER806_CAPTURE_PATH, JSON.stringify({
  present: Object.keys(env).filter((k) => serverOnly.includes(k.toUpperCase())),
  leakedValueCount: Object.values(env).filter((v) => typeof v === "string" && v.includes("synthetic-mer806-server")).length,
  bearer: env.PAPERCLIP_API_KEY ?? null,
  agentId: env.PAPERCLIP_AGENT_ID ?? null,
  anthropic: env.ANTHROPIC_API_KEY ?? null,
}));
const sid = "11111111-1111-4111-8111-111111111111";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model: "claude-sonnet" }));
console.log(JSON.stringify({ type: "result", session_id: sid, result: "ok", usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 } }));
`,
      "utf8",
    );
    await fs.chmod(commandPath, 0o755);
    process.env.HOME = root;
    process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;

    const result = await execute({
      runId: "run-mer806-claude",
      agent: { id: "agent-mer806", companyId: "co-mer806", name: "Claude", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        engine: "cli",
        command: commandPath,
        cwd: workspace,
        env: {
          ...Object.fromEntries(
            SERVER_ONLY.map((n) => [n, `synthetic-mer806-server-config-${n.toLowerCase()}`]),
          ),
          ANTHROPIC_API_KEY: "synthetic-mer806-anthropic",
          MER806_CAPTURE_PATH: capturePath,
        },
      },
      context: {},
      authToken: "synthetic-mer806-run-bearer",
      onLog: async () => {},
    } as any);

    expect(result.exitCode).toBe(0);
    const capture = JSON.parse(await fs.readFile(capturePath, "utf8"));
    expect(capture.present).toEqual([]);
    expect(capture.leakedValueCount).toBe(0);
    expect(capture.bearer).toBe("synthetic-mer806-run-bearer");
    expect(capture.agentId).toBe("agent-mer806");
    expect(capture.anthropic).toBe("synthetic-mer806-anthropic");
    // The version probe is a launched child too: it gets no server-only authority either.
    const probe = JSON.parse(await fs.readFile(`${capturePath}.version`, "utf8"));
    expect(probe).toEqual({ present: [], leakedValueCount: 0 });
  });
});
