/**
 * MER-806: the real hermes_local launch must not hand server-only authority to
 * the Hermes worker, whether inherited from the server's environment or bound
 * in adapter config, while the run bearer, runtime tools and provider inputs
 * still arrive. Nothing is mocked: execute() runs the real runChildProcess
 * against a fake `hermes` that records names/booleans only. All values are
 * harmless synthetic sentinels.
 */
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";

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

const PARENT_NAMES = [
  ...SERVER_ONLY,
  "PAPERCLIP_API_KEY",
  "PAPERCLIP_RUNTIME_API_URL",
  "PAPERCLIP_LISTEN_HOST",
  "PAPERCLIP_LISTEN_PORT",
  "PAPERCLIP_API_URL",
];

describe("hermes_local launch withholds server-only authority (MER-806)", () => {
  const saved: Record<string, string | undefined> = {};
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "mer806-hermes-"));
    for (const name of PARENT_NAMES) saved[name] = process.env[name];
    for (const name of SERVER_ONLY) {
      process.env[name] = `synthetic-mer806-server-parent-${name.toLowerCase()}`;
    }
    process.env.PAPERCLIP_API_KEY = "synthetic-mer806-parent-bearer";
    process.env.PAPERCLIP_RUNTIME_API_URL = "http://127.0.0.1:39998";
    process.env.PAPERCLIP_LISTEN_HOST = "127.0.0.1";
    process.env.PAPERCLIP_LISTEN_PORT = "39998";
    delete process.env.PAPERCLIP_API_URL;
  });

  afterEach(async () => {
    for (const name of PARENT_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("the launched Hermes child sees none of them; run, runtime and provider inputs arrive", async () => {
    const out = path.join(dir, "probe.json");
    const fakeHermes = path.join(dir, "hermes");
    await writeFile(
      fakeHermes,
      `#!${process.execPath}
const fs = require("node:fs");
const serverOnly = ${JSON.stringify(SERVER_ONLY)};
const env = process.env;
fs.writeFileSync(env.MER806_PROBE_OUT, JSON.stringify({
  present: Object.keys(env).filter((k) => serverOnly.includes(k.toUpperCase())),
  leakedValueCount: Object.values(env).filter((v) => typeof v === "string" && v.includes("synthetic-mer806-server")).length,
  bearer: env.PAPERCLIP_API_KEY ?? null,
  apiUrl: env.PAPERCLIP_API_URL ?? null,
  runtimeApiUrl: env.PAPERCLIP_RUNTIME_API_URL ?? null,
  runId: env.PAPERCLIP_RUN_ID ?? null,
  agentId: env.PAPERCLIP_AGENT_ID ?? null,
  taskId: env.PAPERCLIP_TASK_ID ?? null,
  toolsToken: env.PAPERCLIP_RUNTIME_TOOLS_TOKEN ?? null,
  anthropic: env.ANTHROPIC_API_KEY ?? null,
  openai: env.OPENAI_API_KEY ?? null,
  hermesHome: env.HERMES_HOME ?? null,
}));
`,
    );
    await chmod(fakeHermes, 0o755);

    const configEnv: Record<string, string> = {
      ...Object.fromEntries(
        SERVER_ONLY.map((n) => [n, `synthetic-mer806-server-config-${n.toLowerCase()}`]),
      ),
      paperclip_agent_jwt_secret: "synthetic-mer806-server-config-lower",
      PAPERCLIP_API_KEY: "synthetic-mer806-config-bearer",
      ANTHROPIC_API_KEY: "synthetic-mer806-anthropic",
      OPENAI_API_KEY: "synthetic-mer806-openai",
      HERMES_HOME: path.join(dir, "hermes-home"),
      MER806_PROBE_OUT: out,
    };

    const result = await execute({
      runId: "run-mer806",
      agent: {
        id: "agent-mer806",
        companyId: "company-mer806",
        name: "Hermes",
        adapterType: "hermes_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command: fakeHermes,
        provider: "anthropic",
        model: "claude-synthetic",
        cwd: dir,
        timeoutSec: 20,
        graceSec: 2,
        persistSession: false,
        env: configEnv,
      },
      context: { issueId: "issue-mer806", wakeReason: "manual", paperclipWake: null },
      authToken: "synthetic-mer806-run-bearer",
      runtimeTools: {
        mcpEndpoint: "http://127.0.0.1:39998/mcp",
        bearerToken: "synthetic-mer806-tools-token",
        expiresAt: "2099-01-01T00:00:00Z",
        rest: {
          connectionsSearch: "http://127.0.0.1:39998/s",
          connectionRequest: "http://127.0.0.1:39998/r",
        },
        tools: ["connections_search"],
        guidance: "synthetic",
      },
      onLog: async () => {},
      onMeta: async () => {},
      onSpawn: async () => {},
    } as any);

    expect(result.exitCode).toBe(0);
    const probe = JSON.parse(await readFile(out, "utf8"));
    // Negative controls: inherited, configured and lowercase copies are gone.
    expect(probe.present).toEqual([]);
    expect(probe.leakedValueCount).toBe(0);
    // Positive controls: the run's own bearer replaces both the parent's and
    // the configured one; connectivity, run context, runtime tools and the
    // operator's provider inputs still arrive.
    expect(probe.bearer).toBe("synthetic-mer806-run-bearer");
    expect(probe.apiUrl).toBe("http://127.0.0.1:39998");
    expect(probe.runtimeApiUrl).toBe("http://127.0.0.1:39998");
    expect(probe.runId).toBe("run-mer806");
    expect(probe.agentId).toBe("agent-mer806");
    expect(probe.taskId).toBe("issue-mer806");
    expect(probe.toolsToken).toBe("synthetic-mer806-tools-token");
    expect(probe.anthropic).toBe("synthetic-mer806-anthropic");
    expect(probe.openai).toBe("synthetic-mer806-openai");
    expect(probe.hermesHome).toBe(path.join(dir, "hermes-home"));
  });
});
