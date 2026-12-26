import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ErrorRules } from "@acp/shared";
import { getAdapter } from "./index.js";

describe("Effort clamping", () => {
  it("preserves supported efforts and clamps to the nearest supported rank", async () => {
    const { clampEffort, EFFORT_ORDER } = await import("./index.js");
    expect(EFFORT_ORDER).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(clampEffort("high", ["low", "high", "max"])).toBe("high");
    expect(clampEffort("max", ["high", "low", "xhigh"])).toBe("xhigh");
    expect(clampEffort("medium", ["max", "low", "high"])).toBe("low");
    expect(clampEffort("low", ["max", "high"])).toBe("high");
    expect(() => clampEffort("medium", [])).toThrow(RangeError);
  });
});

describe("Model, effort and read-only command options", () => {
  const input = { cwd: "/repo", prompt: "--check-this" };
  const sessionId = "session-1";

  it.each(["gpt-6-luna", "gpt-6.3-astra", "gpt-6"])("builds Codex commands for %s", (model) => {
    const codex = getAdapter("codex-cli");
    const options = { ...input, model, effort: "max" as const, readOnly: true };
    const effort = model === "gpt-6" ? "max" : "xhigh";
    const flags = ["-m", model, "-c", `model_reasoning_effort="${effort}"`, "--", input.prompt];
    expect(codex.buildCommand(options).args).toEqual([
      "exec", "--json", "--color", "never", "--sandbox", "read-only", "-C", input.cwd, ...flags
    ]);
    expect(codex.buildResumeCommand({ ...options, sessionId }).args).toEqual([
      "exec", "resume", "--json", "-c", 'sandbox_mode="read-only"', sessionId, ...flags
    ]);
  });

  it("builds Claude commands with settings and all requested options", () => {
    const claude = getAdapter("claude-code");
    const options = { ...input, model: "opus", effort: "high" as const, readOnly: true, settingsFile: "/data/s.json" };
    const base = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "plan"];
    const flags = ["--settings", options.settingsFile, "--model", "opus", "--effort", "high", "--", input.prompt];
    expect(claude.capabilities.supportsEffortFlag).toBe(true);
    expect(claude.buildCommand(options).args).toEqual([...base, ...flags]);
    expect(claude.buildResumeCommand({ ...options, sessionId }).args).toEqual([...base, "--resume", sessionId, ...flags]);
  });

  it("builds agy commands with settings and all requested options", () => {
    const agy = getAdapter("antigravity-cli");
    const options = { ...input, model: "gemini", effort: "max" as const, readOnly: true, settingsFile: "/data/s.json" };
    const base = ["-p", input.prompt, "--output-format", "stream-json", "--mode", "plan"];
    const flags = ["--settings", options.settingsFile, "--model", "gemini", "--effort", "max"];
    expect(agy.buildCommand(options).args).toEqual([...base, ...flags]);
    expect(agy.buildResumeCommand({ ...options, sessionId }).args).toEqual([...base, "--conversation", sessionId, ...flags]);
  });

  it.each(["codex-cli", "claude-code", "antigravity-cli"])("keeps optional flags independent for %s", (id) => {
    const adapter = getAdapter(id);
    const modelFlag = id === "codex-cli" ? "-m" : "--model";
    const effortFlag = id === "codex-cli" ? 'model_reasoning_effort="medium"' : "--effort";
    const commands = (options: Parameters<typeof adapter.buildCommand>[0]) => [
      adapter.buildCommand(options).args,
      adapter.buildResumeCommand({ ...options, sessionId }).args
    ];
    expect(commands({ ...input, readOnly: false })).toEqual(commands(input));
    for (const args of commands({ ...input, readOnly: false })) {
      expect(args).not.toContain(modelFlag);
      expect(args).not.toContain(effortFlag);
      expect(args).not.toContain("plan");
      expect(args).not.toContain("read-only");
      expect(args).not.toContain('sandbox_mode="read-only"');
    }
    for (const args of commands({ ...input, model: "custom" })) {
      expect(args).toContain(modelFlag);
      expect(args).toContain("custom");
      expect(args).not.toContain(effortFlag);
    }
    for (const args of commands({ ...input, effort: "medium" })) {
      expect(args).not.toContain(modelFlag);
      expect(args).toContain(effortFlag);
    }
    for (const args of commands({ ...input, readOnly: true })) {
      expect(args).not.toContain(modelFlag);
      expect(args).not.toContain(effortFlag);
      if (id === "codex-cli") {
        expect(args.some((arg) => arg === "read-only" || arg === 'sandbox_mode="read-only"')).toBe(true);
      } else {
        expect(args).toContain("plan");
      }
    }
  });
});

const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");
const rules: ErrorRules = {
  rate_limit: ["rate[ _-]?limit", "too many requests", "\\b429\\b", "usage limit reached"],
  auth: ["unauthorized", "\\b401\\b", "login (required|needed)"],
  transient: ["econnreset", "\\b503\\b"]
};

function replay(adapterId: string, fixture: string) {
  const adapter = getAdapter(adapterId);
  const lines = fs
    .readFileSync(path.join(fixturesDir, fixture), "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
  return lines.map((l) => adapter.parseLine(l, "stdout"));
}

describe("Golden Trace Replay", () => {
  it("replays codex-success and extracts thread_id, tool_call, and agent_message", () => {
    const events = replay("codex-cli", "codex-success.jsonl");
    expect(events[0]?.externalSessionId).toBe("00000000-0000-4000-8000-000000000001");
    expect(events.some((e) => e.type === "run.tool" && e.highSignal)).toBe(true);
    expect(events.some((e) => e.type === "run.output" && e.highSignal && e.summary.includes("README.md"))).toBe(true);
  });

  it("classifies codex-rate-limit retry-after seconds deterministically", () => {
    const events = replay("codex-cli", "codex-rate-limit.jsonl");
    const err = events.find((e) => e.type === "run.error");
    expect(err).toBeDefined();
    const classified = getAdapter("codex-cli").classifyError(err!.summary, rules);
    expect(classified.errorClass).toBe("rate_limit");
    expect(classified.retryAfterSec).toBe(120);
  });

  it("replays claude-success and extracts session_id, tool_use, and result", () => {
    const events = replay("claude-code", "claude-success.jsonl");
    expect(events[0]?.externalSessionId).toBe("11111111-1111-4111-8111-111111111111");
    expect(events.some((e) => e.type === "run.tool" && e.highSignal)).toBe(true);
    expect(events.some((e) => e.type === "run.output" && e.highSignal && e.summary.includes("All checks passed"))).toBe(true);
  });

  it("classifies claude-rate-limit Retry-After header deterministically", () => {
    const events = replay("claude-code", "claude-rate-limit.jsonl");
    const err = events.find((e) => e.type === "run.error");
    expect(err).toBeDefined();
    const classified = getAdapter("claude-code").classifyError(err!.summary, rules);
    expect(classified.errorClass).toBe("rate_limit");
    expect(classified.retryAfterSec).toBe(90);
  });

  it("handles claude error event type and resolves binaries safely in probeCliVersion", async () => {
    const claude = getAdapter("claude-code");
    const errEv = claude.parseLine(JSON.stringify({ type: "error", message: "API overload" }), "stdout");
    expect(errEv).toMatchObject({ type: "run.error", summary: "API overload", highSignal: true });

    const { probeCliVersion } = await import("./error-classifier.js");
    const okHealth = await probeCliVersion(process.execPath);
    expect(okHealth.ok).toBe(true);
    expect(okHealth.version).toMatch(/^v\d+/);

    const missingHealth = await probeCliVersion("definitely-missing-cli-binary-xyz");
    expect(missingHealth.ok).toBe(false);
    expect(missingHealth.version).toBeNull();
    expect(missingHealth.error).toBeTruthy();
    expect(missingHealth.timedOut).toBeFalsy();
  });

  it("parses millisecond and fractional retry-after durations accurately", async () => {
    const { classifyError } = await import("./error-classifier.js");
    expect(classifyError("429 rate limit, try again in 20ms", rules).retryAfterSec).toBe(1);
    expect(classifyError("429 rate limit, try again in 1.242s", rules).retryAfterSec).toBe(2);
    expect(classifyError("429 rate limit, try again in 2m", rules).retryAfterSec).toBe(120);
  });

  it("replays agy-success and extracts conversation_id, tool step, and final result", () => {
    const events = replay("antigravity-cli", "agy-success.jsonl");
    expect(events[0]?.externalSessionId).toBe("22222222-2222-4222-8222-222222222222");
    expect(events[1]).toMatchObject({ type: "run.tool", summary: "run_command", highSignal: true });
    expect(events[2]).toMatchObject({ type: "run.output", summary: "step_update", highSignal: false });
    expect(events[3]).toMatchObject({ type: "run.output", summary: "Updated README.md", highSignal: true });
    expect(events[4]).toMatchObject({
      type: "run.output",
      summary: "Updated README.md and tests passed.",
      highSignal: true,
      externalSessionId: "22222222-2222-4222-8222-222222222222"
    });
  });

  it("classifies agy-rate-limit error result deterministically", () => {
    const events = replay("antigravity-cli", "agy-rate-limit.jsonl");
    const err = events.find((e) => e.type === "run.error");
    expect(err).toBeDefined();
    const classified = getAdapter("antigravity-cli").classifyError(err!.summary, rules);
    expect(classified.errorClass).toBe("rate_limit");
    expect(classified.retryAfterSec).toBe(45);
  });

  it("maps a failed agy tool step to run.error", () => {
    const line = JSON.stringify({
      event: "step_update",
      step_update: { state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { error: { message: "denied" } } }
    });
    expect(getAdapter("antigravity-cli").parseLine(line, "stdout")).toMatchObject({
      type: "run.error",
      summary: "denied",
      highSignal: true
    });
  });

  it.each([
    [{ tool_name: "run_command", tool_info: { name: "fallback", parameters: { CommandLine: "git push" } } }, "run_command"],
    [{ tool_info: { name: "write_file" } }, "write_file"],
    [{}, "tool"]
  ] as const)("captures active agy tool steps before completion (%j)", (tool, summary) => {
    const data = {
      event: "step_update",
      step_update: { state: "ACTIVE", step_type: "tool", conversation_id: "c1", ...tool }
    };
    expect(getAdapter("antigravity-cli").parseLine(JSON.stringify(data), "stdout")).toEqual({
      type: "run.tool",
      summary,
      data,
      highSignal: false,
      externalSessionId: "c1"
    });
  });

  it("builds agy commands and passes --prefixed prompts verbatim", () => {
    const agy = getAdapter("antigravity-cli");
    const base = ["--output-format", "stream-json", "--mode", "accept-edits"];
    expect(agy.buildCommand({ cwd: "/repo", prompt: "--check-this" })).toEqual({
      command: "agy",
      args: ["-p", "--check-this", ...base],
      cwd: "/repo"
    });
    expect(agy.buildCommand({ cwd: "/repo", prompt: "hi", settingsFile: "/data/s.json" }).args).toEqual([
      "-p", "hi", ...base, "--settings", "/data/s.json"
    ]);
    expect(agy.buildResumeCommand({ cwd: "/repo", sessionId: "c1", prompt: "more", settingsFile: "/data/s.json" }).args).toEqual([
      "-p", "more", ...base, "--conversation", "c1", "--settings", "/data/s.json"
    ]);
  });

  it("places claude --settings before the -- prompt separator", () => {
    const claude = getAdapter("claude-code");
    const input = { cwd: "/repo", prompt: "hi", settingsFile: "/data/s.json" };
    for (const { args } of [claude.buildCommand(input), claude.buildResumeCommand({ ...input, sessionId: "c1" })]) {
      expect(args.slice(-4)).toEqual(["--settings", "/data/s.json", "--", "hi"]);
    }
    expect(claude.buildCommand({ cwd: "/repo", prompt: "hi" }).args).not.toContain("--settings");
  });

  const bridge = {
    serverName: "acp",
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: ["C:\\acp\\mcp-bridge\\dist\\index.js"],
    env: { ACP_MCP_URL: "http://127.0.0.1:1/mcp/lead", ACP_MCP_TOKEN: "super-secret-token" }
  };

  it.each([true, false])("injects claude MCP flags (readOnly: %s)", (readOnly) => {
    const claude = getAdapter("claude-code");
    const input = { cwd: "/repo", prompt: "hi", readOnly, mcpConfigFile: "/data/mcp.json" };
    const flags = [
      "--mcp-config", "/data/mcp.json",
      ...(readOnly ? ["--strict-mcp-config"] : []),
      "--allowedTools", "mcp__acp__*",
      ...(readOnly ? ["--tools", "Read,Grep,Glob"] : [])
    ];
    const base = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", readOnly ? "dontAsk" : "acceptEdits"];
    expect(claude.buildCommand(input).args).toEqual([...base, ...flags, "--", "hi"]);
    expect(claude.buildResumeCommand({ ...input, sessionId: "c1" }).args).toEqual([
      ...base, "--resume", "c1", ...flags, "--", "hi"
    ]);
  });

  it("isolates read-only codex MCP turns from the user's config", () => {
    const bridge = { serverName: "acp", command: "node", args: ["bridge.js"], env: {} };
    const input = { cwd: "/repo", prompt: "p", mcpBridge: bridge };
    const adapter = getAdapter("codex-cli");
    for (const cmd of [
      adapter.buildCommand({ ...input, readOnly: true }),
      adapter.buildResumeCommand({ ...input, readOnly: true, sessionId: "s" })
    ]) {
      expect(cmd.args).toEqual(expect.arrayContaining(["--ignore-user-config", 'windows.sandbox="unelevated"']));
    }
    expect(adapter.buildCommand({ ...input, readOnly: false }).args).not.toContain("--ignore-user-config");
  });

  it("injects TOML-escaped codex MCP overrides without secret values", () => {
    const codex = getAdapter("codex-cli");
    const input = { cwd: "/repo", prompt: "hi", mcpBridge: bridge };
    const flags = [
      "-c", 'mcp_servers.acp.command="C:\\\\Program Files\\\\nodejs\\\\node.exe"',
      "-c", 'mcp_servers.acp.args=["C:\\\\acp\\\\mcp-bridge\\\\dist\\\\index.js"]',
      "-c", 'mcp_servers.acp.env_vars=["ACP_MCP_URL","ACP_MCP_TOKEN"]',
      "--", "hi"
    ];
    for (const { args } of [codex.buildCommand(input), codex.buildResumeCommand({ ...input, sessionId: "c1" })]) {
      expect(args.slice(-flags.length)).toEqual(flags);
      expect(args.join(" ")).not.toContain("super-secret-token");
    }
    expect(codex.buildCommand({ ...input, mcpBridge: { ...bridge, env: {} } }).args.join(" ")).not.toContain("env_vars");
  });

  it("gives agy MCP allow rules and keeps read-only MCP turns from writing", async () => {
    const { buildCliSettingsPayload } = await import("./index.js");
    expect(buildCliSettingsPayload("antigravity-cli", [], { serverName: "acp", readOnly: false })).toEqual({
      permissions: { allow: ["mcp(acp/*)"] }
    });
    expect(buildCliSettingsPayload("antigravity-cli", [], { serverName: "acp", readOnly: true })).toEqual({
      permissions: { allow: ["mcp(acp/*)"], deny: ["write_file(*)", "command(*)", "unsandboxed(*)"] }
    });
    const agy = getAdapter("antigravity-cli");
    const input = { cwd: "c", prompt: "p", readOnly: true };
    const mcpBridge = { serverName: "acp", command: "node", args: [], env: {} };
    expect(agy.buildCommand(input).args).toContain("plan");
    expect(agy.buildCommand({ ...input, mcpBridge }).args).toContain("plan");
    const args = agy.buildCommand({ ...input, mcpBridge, settingsFile: "s.json", addDirs: ["repo"] }).args;
    expect(args).not.toContain("plan");
    expect(args.join(" ")).toContain("--add-dir repo");
    expect(agy.capabilities.supportsMcpInjection).toBe(true);
    expect(getAdapter("claude-code").capabilities.supportsMcpInjection).toBe(true);
    expect(getAdapter("codex-cli").capabilities.supportsMcpInjection).toBe(true);
  });

  it("builds CLI deny-list settings payloads per adapter", async () => {
    const { buildCliSettingsPayload } = await import("./index.js");
    const rulesFor = (p: string) => [`Read(${p})`, `Edit(${p})`, `Write(${p})`];
    const windows = { permissions: { deny: [...rulesFor("//c/repo/.env"), ...rulesFor("/c/repo/.env")] } };

    expect(buildCliSettingsPayload("claude-code", ["C:\\repo\\.env"])).toEqual(windows);
    expect(buildCliSettingsPayload("claude-code", ["C:\\repo\\.env", "C:/repo/.env"])).toEqual(windows);
    expect(buildCliSettingsPayload("claude-code", ["/repo/.env"])).toEqual({
      permissions: { deny: [...rulesFor("//repo/.env"), ...rulesFor("/repo/.env")] }
    });
    expect(buildCliSettingsPayload("antigravity-cli", ["C:\\repo\\.env"])).toEqual({
      permissions: { deny: ["read_file(C:\\repo\\.env)", "write_file(C:\\repo\\.env)"] }
    });
    expect(buildCliSettingsPayload("codex-cli", ["C:\\repo\\.env"])).toBeNull();
    expect(buildCliSettingsPayload("claude-code", [])).toBeNull();
  });

  it("denies only writing to read-only folders", async () => {
    const { buildCliSettingsPayload } = await import("./index.js");
    const edits = (p: string) => [`Edit(${p})`, `Edit(${p}/**)`];

    expect(buildCliSettingsPayload("claude-code", [], undefined, ["C:\\data\\skills"])).toEqual({
      permissions: { deny: [...edits("//c/data/skills"), ...edits("/c/data/skills")] }
    });
    expect(buildCliSettingsPayload("antigravity-cli", [], undefined, ["/data/skills"])).toEqual({
      permissions: { deny: ["write_file(/data/skills)", "write_file(/data/skills/**)"] }
    });
    expect(buildCliSettingsPayload("antigravity-cli", ["/repo/.env"], undefined, ["/data/skills"])).toEqual({
      permissions: { deny: ["read_file(/repo/.env)", "write_file(/repo/.env)", "write_file(/data/skills)", "write_file(/data/skills/**)"] }
    });
    expect(buildCliSettingsPayload("codex-cli", [], undefined, ["/data/skills"])).toBeNull();
    expect(buildCliSettingsPayload("claude-code", [], undefined, [" "])).toBeNull();
  });

  it("allows the given commands to run without asking", async () => {
    const { buildCliSettingsPayload } = await import("./index.js");
    const allow = (id: string) => buildCliSettingsPayload(id, [], undefined, [], ["node test.mjs"]);

    expect(allow("claude-code")).toEqual({ permissions: { allow: ["Bash(node test.mjs)", "PowerShell(node test.mjs)"] } });
    expect(allow("antigravity-cli")).toEqual({ permissions: { allow: ["command(node test.mjs)"] } });
    expect(allow("codex-cli")).toBeNull();
  });

  it("gives claude one --add-dir per extra folder, on new and resumed runs", () => {
    const claude = getAdapter("claude-code");
    const input = { cwd: "/repo", prompt: "hi", addDirs: ["/a", "/b c"] };
    for (const { args } of [claude.buildCommand(input), claude.buildResumeCommand({ ...input, sessionId: "c1" })]) {
      // --add-dir takes several values, so only another flag or `--` may follow each folder.
      expect(args.slice(-6)).toEqual(["--add-dir", "/a", "--add-dir", "/b c", "--", "hi"]);
    }
    expect(claude.buildCommand({ cwd: "/repo", prompt: "hi" }).args).not.toContain("--add-dir");
  });

  it("gives agy one --add-dir per extra folder, on new and resumed runs", () => {
    const agy = getAdapter("antigravity-cli");
    const input = { cwd: "/repo", prompt: "hi", addDirs: ["/a", "/b c"] };
    for (const { args } of [agy.buildCommand(input), agy.buildResumeCommand({ ...input, sessionId: "c1" })]) {
      expect(args.join("|")).toContain("--add-dir|/a|--add-dir|/b c");
    }
  });
});

it("keeps validated targets unchanged on start and resume", async () => {
  const { MANUAL_MODELS } = await import("@acp/shared");
  for (const [id, models] of Object.entries(MANUAL_MODELS)) {
    const adapter = getAdapter(id);
    for (const { model, efforts } of models) for (const effort of efforts) {
      const input = { cwd: "/repo", prompt: "check", model, effort };
      for (const { args } of [adapter.buildCommand(input), adapter.buildResumeCommand({ ...input, sessionId: "id" })]) {
        expect(args[args.indexOf(id === "codex-cli" ? "-m" : "--model") + 1]).toBe(model);
        if (id === "codex-cli") expect(args).toContain(`model_reasoning_effort="${effort}"`);
        else expect(args[args.indexOf("--effort") + 1]).toBe(effort);
      }
    }
  }
});
