import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  AcpCommandSpec,
  AcpProjectConfig,
  AdapterContract,
  AuditFinding,
  EvidenceBundlePayload,
  Task,
  VerifyCheckResult,
  Workspace
} from "@acp/shared";
import { getAdapter } from "@acp/adapters";
import { MAX_PROMPT_CHARS, NO_VERDICT_FINDING, promptCost } from "@acp/shared";
import { childEnv, resolveExecutable, scrubSecretsAndPii } from "@acp/core";
import { codexEnv, type ProviderPool } from "./provider-pool.js";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_TAIL = 4_000;

/** Keep the prompt below Windows' command-line limit while retaining its beginning. */
export function clampCliPrompt(prompt: string, maxChars = MAX_PROMPT_CHARS): string {
  const limit = Number.isNaN(maxChars) ? MAX_PROMPT_CHARS : Math.max(0, Math.min(Math.floor(maxChars), MAX_PROMPT_CHARS));
  // Windows' argv quoting can double backslashes and quotes. Reserve space for the
  // adapter's other arguments by applying the same budget to the escaped prompt.
  let length = 0;
  let end = 0;
  for (const character of prompt) {
    const cost = promptCost(character);
    if (length + cost > limit) break;
    length += cost;
    end += character.length;
  }
  if (end === prompt.length) return prompt;
  const marker = "\n...[prompt truncated]";
  if (limit <= marker.length) return prompt.slice(0, end);
  // Text from an issue or a pull request comment must not run into what follows: a block that is cut into gets its closing marker back.
  const blocks = [...prompt.matchAll(/<<<(ISSUE|COMMENT)-([0-9a-f]{16})\n/g)]
    .map((m) => ({ start: m.index + m[0].length, close: `${m[1]}-${m[2]}>>>` }))
    .filter((block) => prompt.includes(block.close));
  const tail = (kept: string) => marker + blocks
    .filter((block) => kept.length >= block.start && !kept.includes(block.close))
    .map((block) => `\n${block.close}`).join("");
  let prefix = prompt.slice(0, end);
  while (prefix && length + tail(prefix).length > limit) {
    const last = prefix.at(-1)!;
    const width = /[\uDC00-\uDFFF]/.test(last) ? 2 : 1;
    length -= promptCost(prefix.slice(-width));
    prefix = prefix.slice(0, -width);
  }
  return prefix + tail(prefix);
}

export interface VerificationGateDeps {
  providerPool?: ProviderPool;
  resolveAdapter?: (id: string) => AdapterContract;
}

type VerificationOptions = {
  task: Task;
  workspace: Workspace;
  worktreePath: string;
  acpConfig: AcpProjectConfig | null;
  commandsApproved: boolean;
  diff: string;
  primaryMembershipId: string | null;
  skipVerification?: boolean;
  taskEnv?: Record<string, string>;
  /** True once the task or the daemon is stopping: no further reviewer is started. */
  stopRequested?: () => boolean;
};

function diffLines(diff: string): number {
  let count = 0;
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[+-]/.test(line)) count++;
  }
  return count;
}

function riskyFiles(diff: string): string[] {
  const found = new Set<string>();
  const paths = [...diff.matchAll(/^(?:\+\+\+|---) [ab]\/([^\t\r\n]+)|^(?:rename from|rename to) ([^\r\n]+)|^diff --git (?:"a\/[^"\r\n]+"|a\/[^\r\n]+?) (?:"b\/([^"\r\n]+)"|b\/([^\r\n]+))/gm)]
    .map((match) => (match[1] ?? match[2] ?? match[3] ?? match[4])!);
  for (const filePath of paths) {
    const file = filePath.replace(/\\/g, "/");
    if (/auth|middleware|security|migration|(?:^|\/)\.env(?:\.|$)|(?:^|\/)\.acp\.yaml$|\.pem$|\.key$|process-tree|worktree-bootstrap/i.test(file)) found.add(file);
  }
  return [...found];
}

async function runCommand(spec: AcpCommandSpec, cwd: string, name: "build" | "lint" | "test", taskEnv?: Record<string, string>) {
  const started = Date.now();
  const command = scrubSecretsAndPii([spec.command, ...spec.args].join(" ")).text;
  try {
    const resolved = resolveExecutable(spec.command, spec.args, { cwd });
    const result = await execFileAsync(resolved.command, resolved.args, {
      cwd,
      env: childEnv(taskEnv),
      shell: false,
      windowsHide: true,
      timeout: spec.timeoutSec * 1000,
      maxBuffer: 1024 * 1024,
      encoding: "utf8"
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    return {
      name, command, ok: true, exitCode: 0,
      outputTail: scrubSecretsAndPii(output).text.slice(-MAX_OUTPUT_TAIL),
      durationMs: Date.now() - started
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };
    const output = `${err.stdout ?? ""}${err.stderr ?? ""}${err.message ?? ""}`;
    return {
      name, command, ok: false,
      exitCode: typeof err.code === "number" ? err.code : null,
      outputTail: scrubSecretsAndPii(output).text.slice(-MAX_OUTPUT_TAIL),
      durationMs: Date.now() - started
    };
  }
}

/** Runs the project's build, lint and test commands in order. The caller checks that they are approved. */
export async function runVerifyCommands(acpConfig: AcpProjectConfig, cwd: string, env?: Record<string, string>): Promise<VerifyCheckResult[]> {
  const checks: VerifyCheckResult[] = [];
  for (const name of ["build", "lint", "test"] as const) {
    for (const command of acpConfig.verify[name]) checks.push(await runCommand(command, cwd, name, env));
  }
  return checks;
}

/** Reviewers often wrap the JSON in prose, so fenced blocks are tried (last first) before the whole text. */
function findInText<T>(text: string, parse: (block: string) => T | null): T | null {
  const fenced = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi)].map((match) => match[1]!);
  for (const block of fenced.reverse()) {
    const parsed = parse(block);
    if (parsed !== null) return parsed;
  }
  return parse(text);
}

function highSignalMessages(adapter: AdapterContract, output: string): string[] {
  return output.split(/\r?\n/).flatMap((line) => {
    try {
      const event = adapter.parseLine(line, "stdout");
      return event.type === "run.output" && event.highSignal ? [event.summary] : [];
    } catch {
      return [];
    }
  });
}

/** What a failed CLI run reported as errors. Answers and echoed input are not read as a limit message. */
function errorLines(adapter: AdapterContract, output: { stdout?: string; stderr?: string }): string {
  const reported = (output.stdout ?? "").split(/\r?\n/).flatMap((line) => {
    const event = adapter.parseLine(line, "stdout");
    return event.type === "run.error" ? [event.summary] : [];
  });
  return [...reported, output.stderr ?? ""].join("\n").trim();
}

/** Candidate walk: the whole output, then CLI messages (last first), then raw lines (last first). */
function findInCliOutput<T>(adapter: AdapterContract, output: string, parse: (block: string) => T | null): T | null {
  const whole = findInText(output, parse);
  if (whole !== null) return whole;
  for (const message of highSignalMessages(adapter, output).reverse()) {
    const parsed = findInText(message, parse);
    if (parsed !== null) return parsed;
  }
  for (const line of output.split(/\r?\n/).reverse()) {
    const parsed = findInText(line, parse);
    if (parsed !== null) return parsed;
  }
  return null;
}

// Structural stand-in for a Zod schema: zod is not a daemon dependency.
export interface JsonSchemaLike<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

export function parseCliJson<T>(adapter: AdapterContract, output: string, schema: JsonSchemaLike<T>): T | null {
  return findInCliOutput(adapter, output, (block) => {
    let value: unknown;
    try { value = JSON.parse(block.trim()); } catch { return null; }
    const result = schema.safeParse(value);
    return result.success ? result.data : null;
  });
}

function parseAuditBlock(output: string): { summary: string; findings: AuditFinding[] } | null {
  const findings: AuditFinding[] = [];
  let parsed: unknown;
  try { parsed = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "")); } catch { return null; }
  const candidate = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  const rawFindings = Array.isArray(candidate?.findings) ? candidate.findings : Array.isArray(parsed) ? parsed : [];
  if (!Array.isArray(candidate?.findings) && !Array.isArray(parsed)) return null;
  for (const item of rawFindings) {
    const value = (item && typeof item === "object" ? item : { summary: item ?? undefined }) as Record<string, unknown>;
    const grade = typeof value.severity === "string" ? value.severity.trim().toLowerCase() : null;
    findings.push({
      // Fail closed: a grade we cannot read (e.g. "critical") blocks like "high".
      severity: grade === "medium" || grade === "low" ? grade : "high",
      summary: scrubSecretsAndPii(String(value.summary ?? value.detail ?? "Audit finding")).text.slice(0, MAX_OUTPUT_TAIL),
      ...(typeof value.filePath === "string" ? { filePath: scrubSecretsAndPii(value.filePath).text } : {})
    });
  }
  const summary = candidate && typeof candidate.summary === "string" ? candidate.summary : output.trim().slice(0, 1000);
  return { summary: scrubSecretsAndPii(summary || (findings.length ? `${findings.length} finding(s)` : "No findings reported")).text.slice(0, MAX_OUTPUT_TAIL), findings };
}

function parseAuditOutput(adapter: AdapterContract, output: string): { summary: string; findings: AuditFinding[] } {
  const direct = findInCliOutput(adapter, output, parseAuditBlock);
  if (direct) return direct;
  const messages = highSignalMessages(adapter, output);
  const summary = scrubSecretsAndPii(messages.join("\n") || output).text.trim().slice(0, MAX_OUTPUT_TAIL);
  const findings = Array.from(summary.matchAll(/^\s*(?:[-*]\s*)?(?:\[|\*\*)?(critical|blocker|high|medium|low)(?:\s+severity)?(?:\]|\*\*)?\s*[:\-]\s*(.+)$/gim),
    (match): AuditFinding => {
      const grade = match[1]!.toLowerCase();
      return { severity: grade === "medium" || grade === "low" ? grade : "high", summary: match[2]! };
    });
  // No verdict means nothing was reviewed, which must not pass as a clean audit.
  if (findings.length === 0) findings.push({ severity: "high", summary: NO_VERDICT_FINDING });
  return { summary: summary || "Audit produced no output", findings };
}

export class VerificationGate {
  private readonly resolveAdapter: (id: string) => AdapterContract;

  constructor(private readonly deps: VerificationGateDeps = {}) {
    this.resolveAdapter = deps.resolveAdapter ?? getAdapter;
  }

  async run(opts: VerificationOptions): Promise<EvidenceBundlePayload> {
    const checks = opts.acpConfig && opts.commandsApproved && !opts.skipVerification
      ? await runVerifyCommands(opts.acpConfig, opts.worktreePath, opts.taskEnv)
      : [];

    const lineCount = diffLines(opts.diff);
    let audit: EvidenceBundlePayload["audit"] = null;
    if (opts.diff.trim().length > 0 && this.deps.providerPool) {
      const pool = this.deps.providerPool;
      // Accounts that turned out to be at their limit: the next one in line reviews instead.
      const limited = new Set<string>();
      for (;;) {
        const excludeIds = new Set(limited);
        if (opts.primaryMembershipId) excludeIds.add(opts.primaryMembershipId);
        let membership = pool.selectMembership({ excludeIds });
        let sameMembershipFallback = false;
        if (!membership && opts.primaryMembershipId && !limited.has(opts.primaryMembershipId)) {
          const fallback = pool.selectMembership({ preferredId: opts.primaryMembershipId, excludeIds: limited });
          if (fallback?.id === opts.primaryMembershipId) {
            membership = fallback;
            sameMembershipFallback = true;
          }
        }
        if (!membership) break;
        const adapter = this.resolveAdapter(membership.adapter);
        pool.acquireSlot(membership.id);
        try {
          const prompt = clampCliPrompt(scrubSecretsAndPii([
            "Review this worktree diff as a read-only independent auditor.",
            "Return concise JSON: {summary:string, findings:[{severity:'high'|'medium'|'low',filePath?:string,summary:string}]}.",
            "Task:", clampCliPrompt(opts.task.prompt, 6000), "Diff:", opts.diff
          ].join("\n")).text);
          const command = adapter.buildCommand({ cwd: opts.worktreePath, prompt, effort: sameMembershipFallback ? "low" : undefined, readOnly: true });
          const resolved = resolveExecutable(command.command === adapter.binary ? membership.binary : command.command, command.args, { cwd: command.cwd });
          const env = childEnv(codexEnv(membership));
          delete env.CLAUDECODE;
          const result = await execFileAsync(resolved.command, resolved.args, { cwd: command.cwd, env, shell: false, windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024, encoding: "utf8" });
          const parsed = parseAuditOutput(adapter, [result.stdout, result.stderr].filter(Boolean).join("\n"));
          audit = { reviewerMembershipId: membership.id, reviewerAdapter: adapter.id, sameMembershipFallback, ...parsed };
          break;
        } catch (error) {
          const summary = `Audit unavailable (${(error as NodeJS.ErrnoException).code ?? "execution error"})`;
          audit = { reviewerMembershipId: membership.id, reviewerAdapter: adapter.id, sameMembershipFallback, summary, findings: [{ severity: "high", summary }] };
          const failure = errorLines(adapter, error as { stdout?: string; stderr?: string });
          const classified = failure ? adapter.classifyError(failure, pool.getErrorRules()) : null;
          if (classified?.errorClass !== "rate_limit") break;
          if (!classified.modelScoped) pool.markCooldown(membership.id, classified.retryAfterSec, classified.summary);
          limited.add(membership.id);
          if (opts.stopRequested?.()) break;
        } finally {
          pool.releaseSlot(membership.id);
        }
      }
      if (!audit) {
        const summary = "No eligible reviewer membership is available";
        audit = { reviewerMembershipId: null, reviewerAdapter: null, sameMembershipFallback: false, summary, findings: [{ severity: "high", summary }] };
      }
    } else if (opts.diff.trim().length > 0) {
      const summary = "No provider pool is available for audit";
      audit = { reviewerMembershipId: null, reviewerAdapter: null, sameMembershipFallback: false, summary, findings: [{ severity: "high", summary }] };
    }
    return { checks, audit, riskyFiles: riskyFiles(opts.diff), diffLineCount: lineCount };
  }
}

