import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isForbiddenConfigEnvKey,
  isServerOnlyAuthorityEnvKey,
  refreshPaperclipWorkspaceEnvForExecution,
  runChildProcess,
  sanitizeInheritedPaperclipEnv,
  stripServerOnlyAuthorityEnv,
} from "./server-utils.js";

// MER-806: server-only authority must never reach an agent process. All
// values here are harmless synthetic sentinels; the child probes report names
// and booleans only.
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

// Run-scoped credentials, connectivity and operator-bound provider inputs a
// worker legitimately receives.
const PERMITTED = [
  "PAPERCLIP_RUNTIME_TOOLS_TOKEN",
  "PAPERCLIP_GITHUB_BROKER_TOKEN",
  "PAPERCLIP_GITHUB_BRIDGE_TOKEN",
  "PAPERCLIP_RUNTIME_API_URL",
  "PAPERCLIP_API_URL",
  "PAPERCLIP_TASK_ID",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GH_TOKEN",
  "DATABASE_URL",
  "AWS_SECRET_ACCESS_KEY",
] as const;

const sentinel = (name: string, where: string) => `synthetic-mer806-${where}-${name.toLowerCase()}`;

// Prints, for the launched child: which server-only names it can see, and
// whether each permitted input arrived with the exact synthetic value.
const PROBE = `
const serverOnly = ${JSON.stringify(SERVER_ONLY)};
const env = process.env;
const lower = Object.keys(env).filter((k) => serverOnly.includes(k.toUpperCase()));
const leakedValues = Object.values(env).filter((v) => typeof v === "string" && v.includes("synthetic-mer806-server"));
process.stdout.write(JSON.stringify({
  present: lower,
  leakedValueCount: leakedValues.length,
  bearer: env.PAPERCLIP_API_KEY ?? null,
  runtimeApiUrl: env.PAPERCLIP_RUNTIME_API_URL ?? null,
  toolsToken: env.PAPERCLIP_RUNTIME_TOOLS_TOKEN ?? null,
  anthropic: env.ANTHROPIC_API_KEY ?? null,
  openai: env.OPENAI_API_KEY ?? null,
  agentId: env.PAPERCLIP_AGENT_ID ?? null,
  hasPath: typeof env.PATH === "string" && env.PATH.length > 0,
}));
`;

describe("server-only authority classification", () => {
  it("classifies every server signing/verification/decryption name, in any case", () => {
    for (const name of SERVER_ONLY) {
      expect(isServerOnlyAuthorityEnvKey(name), name).toBe(true);
      expect(isServerOnlyAuthorityEnvKey(name.toLowerCase()), name).toBe(true);
      expect(isForbiddenConfigEnvKey(name), name).toBe(true);
    }
  });

  it("leaves run-scoped credentials, connectivity and provider inputs alone", () => {
    for (const name of PERMITTED) {
      expect(isServerOnlyAuthorityEnvKey(name), name).toBe(false);
      expect(isForbiddenConfigEnvKey(name), name).toBe(false);
    }
    // The run bearer stays forbidden from config, but it is not server-only:
    // the harness sets it for the run.
    expect(isServerOnlyAuthorityEnvKey("PAPERCLIP_API_KEY")).toBe(false);
    expect(isForbiddenConfigEnvKey("PAPERCLIP_API_KEY")).toBe(true);
  });

  it("strips in place and reports the names it removed", () => {
    const env: Record<string, string> = {
      BETTER_AUTH_SECRET: "x",
      paperclip_agent_jwt_secret: "x",
      ANTHROPIC_API_KEY: "keep",
    };
    expect(stripServerOnlyAuthorityEnv(env).sort()).toEqual([
      "BETTER_AUTH_SECRET",
      "paperclip_agent_jwt_secret",
    ]);
    expect(env).toEqual({ ANTHROPIC_API_KEY: "keep" });
  });

  it("drops non-PAPERCLIP_ server authority from inherited env", () => {
    const sanitized = sanitizeInheritedPaperclipEnv({
      BETTER_AUTH_SECRET: "synthetic",
      PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100",
      OPENAI_API_KEY: "synthetic-provider",
      PATH: "/usr/bin",
    });
    expect(Object.hasOwn(sanitized, "BETTER_AUTH_SECRET")).toBe(false);
    expect(sanitized.PAPERCLIP_RUNTIME_API_URL).toBe("http://127.0.0.1:3100");
    expect(sanitized.OPENAI_API_KEY).toBe("synthetic-provider");
  });

  it("never accepts server-only authority from config env", () => {
    const env: Record<string, string> = {};
    refreshPaperclipWorkspaceEnvForExecution({
      env,
      envConfig: {
        ...Object.fromEntries(SERVER_ONLY.map((n) => [n, sentinel(n, "server-config")])),
        ANTHROPIC_API_KEY: "synthetic-provider-config",
      },
      workspaceCwd: null,
    });
    for (const name of SERVER_ONLY) expect(Object.hasOwn(env, name), name).toBe(false);
    expect(env.ANTHROPIC_API_KEY).toBe("synthetic-provider-config");
  });
});

describe("runChildProcess withholds server-only authority from the launched child", () => {
  const saved: Record<string, string | undefined> = {};
  const parentNames = [...SERVER_ONLY, "PAPERCLIP_API_KEY", "PAPERCLIP_RUNTIME_API_URL"];

  beforeEach(() => {
    for (const name of parentNames) saved[name] = process.env[name];
    // A synthetic server environment: every server-only name, a stale parent
    // bearer, and the one connectivity name the sanitizer keeps.
    for (const name of SERVER_ONLY) process.env[name] = sentinel(name, "server-parent");
    process.env.PAPERCLIP_API_KEY = "synthetic-mer806-parent-bearer";
    process.env.PAPERCLIP_RUNTIME_API_URL = "http://127.0.0.1:39999";
  });

  afterEach(() => {
    for (const name of parentNames) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  function hermesStyleEnv(): Record<string, string> {
    // What hermes_local handed over before the fix: a full copy of the
    // server's environment, then explicit config bindings (including a
    // lowercase spelling), then run values.
    return {
      ...(process.env as Record<string, string>),
      ...Object.fromEntries(SERVER_ONLY.map((n) => [n, sentinel(n, "server-config")])),
      paperclip_tool_action_signing_secret: sentinel("lower", "server-config"),
      PAPERCLIP_API_KEY: "synthetic-mer806-run-bearer",
      PAPERCLIP_RUNTIME_TOOLS_TOKEN: "synthetic-mer806-tools-token",
      ANTHROPIC_API_KEY: "synthetic-mer806-anthropic",
      OPENAI_API_KEY: "synthetic-mer806-openai",
      PAPERCLIP_AGENT_ID: "agent-mer806",
    };
  }

  it("local launch: inherited, re-injected and configured copies are all absent; run inputs survive", async () => {
    const result = await runChildProcess(randomUUID(), process.execPath, ["-e", PROBE], {
      cwd: process.cwd(),
      env: hermesStyleEnv(),
      timeoutSec: 10,
      graceSec: 1,
      onLog: async () => {},
    });
    expect(result.exitCode).toBe(0);
    const probe = JSON.parse(result.stdout);
    expect(probe.present).toEqual([]);
    expect(probe.leakedValueCount).toBe(0);
    expect(probe.bearer).toBe("synthetic-mer806-run-bearer");
    expect(probe.runtimeApiUrl).toBe("http://127.0.0.1:39999");
    expect(probe.toolsToken).toBe("synthetic-mer806-tools-token");
    expect(probe.anthropic).toBe("synthetic-mer806-anthropic");
    expect(probe.openai).toBe("synthetic-mer806-openai");
    expect(probe.agentId).toBe("agent-mer806");
    expect(probe.hasPath).toBe(true);
  });

  it("remote (ssh) launch: server-only authority is not in the ssh argv, its stdin script or its env", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mer806-ssh-"));
    try {
      const fakeSsh = path.join(dir, "ssh");
      await writeFile(
        fakeSsh,
        `#!${process.execPath}
const serverOnly = ${JSON.stringify(SERVER_ONLY)};
// Since 2026.1120 the remote command travels as one base64 line on stdin (SSH_STDIN_COMMAND), not in argv:
// judge everything the remote side can read, argv plus the decoded script.
let buffered = "";
let done = false;
function report() {
  if (done) return;
  done = true;
  const line = buffered.split("\\n")[0] ?? "";
  const script = line ? Buffer.from(line, "base64").toString("utf8") : "";
  const launch = process.argv.slice(2).join(" ") + "\\n" + script;
  process.stdout.write(JSON.stringify({
    argvNames: serverOnly.filter((n) => launch.toUpperCase().includes(n)),
    argvValues: launch.includes("synthetic-mer806-server"),
    envNames: Object.keys(process.env).filter((k) => serverOnly.includes(k.toUpperCase())),
    argvBearer: launch.includes("synthetic-mer806-run-bearer"),
    argvProvider: launch.includes("synthetic-mer806-anthropic"),
    stdinScript: script.length > 0,
  }));
  process.exit(0);
}
process.stdin.on("data", (chunk) => { buffered += chunk; if (buffered.includes("\\n")) report(); });
process.stdin.on("end", report);
setTimeout(report, 3000);
`,
      );
      await chmod(fakeSsh, 0o755);
      const env = hermesStyleEnv();
      env.PATH = `${dir}:${env.PATH ?? ""}`;
      const result = await runChildProcess(randomUUID(), "hermes", ["chat"], {
        cwd: process.cwd(),
        env,
        timeoutSec: 10,
        graceSec: 1,
        onLog: async () => {},
        remoteExecution: {
          host: "synthetic.invalid",
          port: 22,
          username: "mer806",
          remoteWorkspacePath: "/srv/w",
          remoteCwd: "/srv/w",
          privateKey: null,
          knownHosts: null,
          strictHostKeyChecking: false,
        },
      });
      expect(result.exitCode).toBe(0);
      const probe = JSON.parse(result.stdout);
      expect(probe.argvNames).toEqual([]);
      expect(probe.argvValues).toBe(false);
      expect(probe.envNames).toEqual([]);
      expect(probe.argvBearer).toBe(true);
      expect(probe.argvProvider).toBe(true);
      expect(probe.stdinScript).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
