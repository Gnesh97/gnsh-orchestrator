import crypto from "node:crypto";
import type { ParsedAdapterEvent } from "@acp/shared";

export interface CriticalAction {
  kind: string;
  detail: string;
  fingerprint: string;
}

function fingerprint(kind: string, detail: string): string {
  return crypto.createHash("sha256").update(`${kind}:${detail}`).digest("hex").slice(0, 16);
}

function records(value: unknown): Record<string, unknown>[] {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap(records);
  const record = value as Record<string, unknown>;
  return [record, ...Object.values(record).flatMap(records)];
}

function normalizedError(summary: string): string {
  return summary.toLowerCase()
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b0x[0-9a-f]+\b/g, "<address>")
    .replace(/:\d+:\d+\b/g, ":<location>")
    .replace(/\s+/g, " ").trim();
}

/**
 * GateGuard (a user's own PreToolUse hook) refuses the first try on purpose, asks the agent for facts
 * and allows the retry, so its denials say nothing about the run being stuck.
 */
// The banner opens a denial, at most after a CLI's own "denied by hook:" prefix. Output that merely quotes it does not.
const GATE_DENIAL = /^\s*(?:[^\n[]{0,80}(?:denied|blocked|hook)[^\n[]{0,40}:\s*)?\[Fact-Forcing Gate\]/i;

function isGateDenial(event: ParsedAdapterEvent): boolean {
  return [event.summary, ...records(event.data).flatMap((record) => Object.values(record))]
    .some((value) => typeof value === "string" && GATE_DENIAL.test(value));
}

/** Finds commands that must be approved before the run can continue. */
export function detectCriticalAction(event: ParsedAdapterEvent): CriticalAction | null {
  if (event.type !== "run.tool") return null;
  const data = event.data ?? {};
  const toolRecords = records(data);
  const serialized = JSON.stringify(data);
  const secretPath = /(?:\.env(?:\.[\w.-]+)?|\.pem|\.key)(?=$|[^\w.-])/i;
  const rules: Array<[string, RegExp]> = [
    ["destructive_delete", /\brm\s+-(?:rf|fr)\b/i],
    ["destructive_sql", /\b(?:drop\s+table|truncate\s+table)\b/i],
    ["force_push", /\bgit\s+push\b[^\r\n]*(?:--force\b|\s-f\b)/i],
    ["external_network", /(?:\bcurl(?:\.exe)?\s+|\bwget(?:\.exe)?\s+|\binvoke-webrequest\b)/i],
    ["secret_access", new RegExp(`(?:>|\\b(?:tee|set-content|out-file|cat|type|get-content|read-file|head|tail|sed|copy|cp)\\b)[^\\r\\n]*${secretPath.source}`, "i")]
  ];
  // Extract actual command arguments from nested adapter payloads. Session IDs,
  // tool IDs and execution status vary when an approved command is retried.
  const commandFields = [...new Set(toolRecords.flatMap((record) => [record.command, record.cmd, record.script, record.CommandLine, record.commandLine])
    .filter((value): value is string => typeof value === "string"))];
  const workingDirectories = [...new Set(toolRecords.flatMap((record) => [record.cwd, record.workdir, record.working_directory, record.Cwd])
    .filter((value): value is string => typeof value === "string"))];
  const strings = toolRecords.flatMap((record) => Object.values(record).filter((value): value is string => typeof value === "string"));
  for (const [kind, pattern] of rules) {
    const detail = [...commandFields, event.summary, ...strings].find((value) => pattern.test(value));
    if (detail) {
      const commands = commandFields.includes(detail) ? commandFields : [detail];
      return { kind, detail: [...commands, ...workingDirectories.map((cwd) => `Working directory: ${cwd}`)].join("\n"),
        fingerprint: fingerprint(kind, JSON.stringify([commands, workingDirectories])) };
    }
  }
  const toolName = /\b(?:write|read|open|edit|update|create|replace)(?:[_-]?(?:file|text))?\b/i;
  for (const record of toolRecords) {
    const target = [record.path, record.file, record.file_path, record.filePath, record.target, record.TargetFile, record.FilePath].find(
      (value): value is string => typeof value === "string" && secretPath.test(value));
    if (target && toolName.test(`${event.summary} ${serialized}`)) {
      const name = String(record.name ?? record.tool ?? event.summary);
      const action = JSON.stringify([name, target, workingDirectories, record.content, record.text, record.new_string,
        record.old_string, record.newText, record.ReplacementContent]);
      return { kind: "secret_access", detail: `${name} ${target}`, fingerprint: fingerprint("secret_access", action) };
    }
  }
  if (toolName.test(event.summary) && secretPath.test(event.summary)) {
    return { kind: "secret_access", detail: event.summary, fingerprint: fingerprint("secret_access", event.summary) };
  }
  // Last resort for less common adapter shapes. Including the entire payload
  // keeps approval scoped to that action even if metadata prevents a repeat match.
  const fallback = rules.find(([, pattern]) => pattern.test(serialized));
  if (fallback) return { kind: fallback[0], detail: serialized, fingerprint: fingerprint(fallback[0], serialized) };
  return null;
}

export interface CircuitBreakerOptions {
  maxRepeatedErrors: number;
  maxConsecutiveToolErrors: number;
  maxDiffLines: number;
}

export type CircuitResult =
  | { tripped: false }
  | { tripped: true; reason: string; fingerprint: string };

export class CircuitBreaker {
  private readonly repeated = new Map<string, number>();
  private consecutiveToolErrors = 0;

  constructor(private readonly options: CircuitBreakerOptions) {}

  recordEvent(event: ParsedAdapterEvent): CircuitResult {
    if (event.type === "run.error") {
      if (isGateDenial(event)) return { tripped: false };
      const normalized = normalizedError(event.summary);
      const fp = fingerprint("error", normalized);
      const count = (this.repeated.get(fp) ?? 0) + 1;
      this.repeated.set(fp, count);
      if (count >= this.options.maxRepeatedErrors) {
        return { tripped: true, reason: "repeated_error", fingerprint: fp };
      }
      // Some adapters emit a failed tool completion as run.error.
      if (records(event.data).some((data) => data.step_type === "tool" || data.type === "tool_result")) {
        return this.recordToolResult(event, true);
      }
      return { tripped: false };
    }

    if (event.type === "run.tool") {
      const toolRecords = records(event.data);
      const isError = toolRecords.some((data) => /^(?:failed|failure|timeout|denied|exception|error)$/i.test(String(data.status ?? "")) ||
        (typeof data.error === "string" && data.error.trim().length > 0) ||
        (typeof data.error === "object" && data.error !== null) ||
        data.error === true || data.is_error === true || data.isError === true ||
        (typeof data.exit_code === "number" && data.exit_code !== 0) ||
        (typeof data.exitCode === "number" && data.exitCode !== 0)) ||
        /(?:failed|failure|timeout|denied|exception|tool_error)/i.test(event.summary);
      const starting = toolRecords.some((data) => /^(?:active|in_progress|started|pending)$/i.test(String(data.state ?? data.status ?? "")) || data.type === "tool_use" || data.type === "item.started");
      if ((starting && !isError) || (isError && isGateDenial(event))) return { tripped: false };
      return this.recordToolResult(event, isError);
    }

    // Output and other events do not prove a successful tool completion.
    return { tripped: false };
  }

  private recordToolResult(event: ParsedAdapterEvent, isError: boolean): CircuitResult {
    this.consecutiveToolErrors = isError ? this.consecutiveToolErrors + 1 : 0;
    if (isError && this.consecutiveToolErrors >= this.options.maxConsecutiveToolErrors) {
      return { tripped: true, reason: "consecutive_tool_errors", fingerprint: fingerprint("tool_error", normalizedError(event.summary)) };
    }
    return { tripped: false };
  }

  checkDiffLines(lineCount: number): CircuitResult {
    if (lineCount > this.options.maxDiffLines) {
      const fp = fingerprint("diff_limit", String(lineCount));
      return { tripped: true, reason: "diff_line_limit", fingerprint: fp };
    }
    return { tripped: false };
  }
}
