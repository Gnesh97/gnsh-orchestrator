import { getAdapter } from "@acp/adapters";
import { describe, expect, it } from "vitest";
import { CircuitBreaker, detectCriticalAction } from "./circuit-breaker.js";
import type { ParsedAdapterEvent } from "@acp/shared";

const event = (type: ParsedAdapterEvent["type"], summary: string, data: Record<string, unknown> = {}): ParsedAdapterEvent => ({ type, summary, data, highSignal: true });

describe("detectCriticalAction", () => {
  it.each(["rm -rf ./tmp", "DROP TABLE users", "TRUNCATE TABLE users", "git push --force origin main", "curl https://example.test", "wget https://example.test", "Invoke-WebRequest https://example.test", "cat .env"]) (
    "flags %s",
    (summary) => {
      const found = detectCriticalAction(event("run.tool", summary));
      expect(found).not.toBeNull();
      expect(found?.fingerprint).toHaveLength(16);
    }
  );

  it("inspects structured tool data", () => {
    expect(detectCriticalAction(event("run.tool", "run_command", { command: "git push -f origin main" }))).not.toBeNull();
    const first = detectCriticalAction(event("run.tool", "run_command", { command: "rm -rf ./one" }));
    const second = detectCriticalAction(event("run.tool", "run_command", { command: "rm -rf ./two" }));
    expect(first?.fingerprint).not.toBe(second?.fingerprint);
    expect(detectCriticalAction(event("run.tool", "write_file", { path: ".env" }))).not.toBeNull();
  });

  it("ignores non-tool events", () => {
    expect(detectCriticalAction(event("run.output", "rm -rf ./tmp"))).toBeNull();
  });

  it("binds approvals to nested tool arguments across adapter session metadata", () => {
    const claude = (session: string, target: string) => event("run.tool", "Bash", {
      session_id: session, message: { content: [{ type: "tool_use", id: session, name: "Bash", input: { command: `rm -rf ${target}` } }] }
    });
    expect(detectCriticalAction(claude("one", "./A"))?.fingerprint).toBe(detectCriticalAction(claude("two", "./A"))?.fingerprint);
    expect(detectCriticalAction(claude("one", "./A"))?.fingerprint).not.toBe(detectCriticalAction(claude("one", "./a"))?.fingerprint);
    const cwdAction = (cwd: string) => detectCriticalAction(event("run.tool", "Bash", { command: "rm -rf ./A", cwd }));
    expect(cwdAction("first")?.fingerprint).not.toBe(cwdAction("second")?.fingerprint);
    expect(detectCriticalAction(event("run.tool", "Edit", { message: { content: [{ name: "Edit", input: { file_path: "keys/private.pem", new_string: "changed" } }] } }))?.kind).toBe("secret_access");
    expect(detectCriticalAction(event("run.tool", "run_command", { step_update: { tool_info: { parameters: { CommandLine: "Invoke-WebRequest https://example.test" } } } }))?.kind).toBe("external_network");
  });
});

describe("CircuitBreaker", () => {
  it("trips on repeated normalized errors and diff cap", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 2, maxConsecutiveToolErrors: 3, maxDiffLines: 10 });
    expect(breaker.recordEvent(event("run.error", " API   overloaded "))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.error", "api overloaded"))).toMatchObject({ tripped: true, reason: "repeated_error" });
    expect(breaker.checkDiffLines(11)).toMatchObject({ tripped: true, reason: "diff_line_limit" });
  });

  it("trips after consecutive failed tool events and resets on success", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 9, maxConsecutiveToolErrors: 2, maxDiffLines: 100 });
    expect(breaker.recordEvent(event("run.tool", "failed", { error: "no" }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.output", "ordinary output"))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.tool", "tool_error", { status: "failed" }))).toMatchObject({ tripped: true, reason: "consecutive_tool_errors" });
    expect(breaker.recordEvent(event("run.tool", "ok"))).toEqual({ tripped: false });
  });

  it("does not count GateGuard denials, which ask for facts and then let the same action through", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 2, maxConsecutiveToolErrors: 2, maxDiffLines: 100 });
    const denial = "[Fact-Forcing Gate]\n\nBefore editing a.ts, present these facts:";
    expect(breaker.recordEvent(event("run.tool", "failed", { error: "no" }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.error", denial, { step_update: { step_type: "tool" } }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.error", denial))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.tool", "command_execution", { item: { exit_code: 1, aggregated_output: denial } }))).toEqual({ tripped: false });
    // A denial is not a success either: the failure before it still counts.
    expect(breaker.recordEvent(event("run.tool", "failed", { error: "no" }))).toMatchObject({ tripped: true, reason: "consecutive_tool_errors" });
  });

  it("counts a failed command whose output only quotes the GateGuard banner", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 9, maxConsecutiveToolErrors: 1, maxDiffLines: 100 });
    const output = "AssertionError: expected '[Fact-Forcing Gate]' to equal ''";
    expect(breaker.recordEvent(event("run.tool", "npm test", { item: { command: "grep '[Fact-Forcing Gate]' .", exit_code: 1, aggregated_output: output } })))
      .toMatchObject({ tripped: true, reason: "consecutive_tool_errors" });
  });

  it("never trips on a Claude Code run whose tools GateGuard refuses", () => {
    const claude = getAdapter("claude-code");
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 1, maxConsecutiveToolErrors: 1, maxDiffLines: 100 });
    const reason = "[Fact-Forcing Gate]\n\nBefore the first Bash command this session, present these facts:";
    const lines = [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: reason }] } },
      { type: "result", is_error: true, result: reason }
    ];
    for (const line of lines) expect(breaker.recordEvent(claude.parseLine(JSON.stringify(line), "stdout"))).toEqual({ tripped: false });
    expect(breaker.recordEvent(claude.parseLine("[Fact-Forcing Gate] GateGuard state could not be persisted.", "stderr"))).toEqual({ tripped: false });
  });

  it("distinguishes tool starts, successful completions and nested failed results", () => {
    const breaker = new CircuitBreaker({ maxRepeatedErrors: 9, maxConsecutiveToolErrors: 2, maxDiffLines: 100 });
    expect(breaker.recordEvent(event("run.tool", "ok", { exit_code: 0, error: false }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.tool", "first", { item: { exit_code: 1 } }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.tool", "start", { type: "item.started" }))).toEqual({ tripped: false });
    expect(breaker.recordEvent(event("run.error", "second", { step_update: { step_type: "tool", tool_info: { error: { message: "failed" } } } }))).toMatchObject({ tripped: true, reason: "consecutive_tool_errors" });
  });
});
