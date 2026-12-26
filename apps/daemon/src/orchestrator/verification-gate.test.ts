import { describe, expect, it, vi } from "vitest";
import { AcpProjectConfigSchema, type AdapterContract, type AdapterRunInput, type DiffComment, type ProviderMembershipConfig, type Task, type Workspace } from "@acp/shared";
import { getAdapter } from "@acp/adapters";
import { buildDiffCommentPrompt } from "./diff-comment-prompt.js";
import { buildCleanHandoffPrompt } from "./clean-handoff.js";
import { clampCliPrompt, VerificationGate } from "./verification-gate.js";
import type { ProviderPool } from "./provider-pool.js";

const task = { id: "task_1", workspaceId: "ws_1", prompt: "Fix it", profile: "quick_fix", status: "running", worktreePath: null, branchName: null, runCount: 1, handoffCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as Task;
const workspace = { id: "ws_1", name: "repo", rootPath: process.cwd(), mainBranch: "main", allowBootstrapCommands: true, acpConfig: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as Workspace;
const membership: ProviderMembershipConfig = { id: "reviewer", adapter: "fake", label: "Reviewer", binary: process.execPath, priority: 1, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 60, enabled: true };

describe("VerificationGate", () => {
  it("clamps prompts to 24000 characters without splitting a surrogate", () => {
    const result = clampCliPrompt("a".repeat(23_999) + "😀" + "b".repeat(100));
    expect(result.length).toBeLessThanOrEqual(24_000);
    expect(result).toContain("[prompt truncated]");
    expect(/^[\s\S]*(?:[\uD800-\uDBFF])$/.test(result)).toBe(false);
  });

  it("closes the issue block it cuts through", () => {
    const close = "ISSUE-0123456789abcdef>>>";
    const prompt = `head\n<<<ISSUE-0123456789abcdef\n${"a".repeat(10_000)}\n${close}`;
    // Cut inside the text, and inside the closing marker itself.
    for (const limit of [600, prompt.length - 5]) {
      const result = clampCliPrompt(prompt, limit);
      expect(result.length).toBeLessThanOrEqual(limit);
      expect(result.endsWith(`\n...[prompt truncated]\n${close}`)).toBe(true);
    }
    expect(clampCliPrompt(`${prompt}\n${"b".repeat(10_000)}`, 11_000)).toMatch(/b\n\.\.\.\[prompt truncated\]$/);
  });

  it("keeps a review comment when the original task alone fills the budget", () => {
    const comment = { externalId: null, filePath: "a.txt", startLine: 1, endLine: 1, codeSnippet: "",
      body: "Rename it." } as DiffComment;
    expect(clampCliPrompt(buildDiffCommentPrompt(comment, "a".repeat(30_000)))).toContain("Rename it.");
  });

  it("cuts everything else before the end of a chosen skill", () => {
    const chosenSkills = `# Selected skills\n${'"s" '.repeat(2_800)}END OF SKILL`;
    const originalPrompt = `Fix it. ${"t".repeat(5_000)} END OF TASK`;
    const steering = [...Array.from({ length: 20 }, (_, i) => `old note ${i} ${"n".repeat(500)}`), "the newest note"];
    const input = { originalPrompt, chosenSkills, steering, reason: `Approved: ${'"r" '.repeat(5_000)}`, constraints: "Do not edit files.",
      catalog: "c".repeat(4_000), diff: "d".repeat(12_000), recentLines: ["line"] };
    const result = clampCliPrompt(buildCleanHandoffPrompt(input));
    expect(result.length).toBeLessThanOrEqual(24_000);
    for (const part of ["Reason: Approved", "END OF TASK", "Do not edit files.", "the newest note", "END OF SKILL"]) expect(result).toContain(part);
    expect(result).not.toContain("old note 0 ");

    // A task that cannot fit beside the skill is cut as well.
    const long = clampCliPrompt(buildCleanHandoffPrompt({ ...input, originalPrompt: "t".repeat(30_000) }));
    expect(long).toContain("END OF SKILL");

    const comment = { externalId: "1", author: "ayse", filePath: "a.txt", startLine: 1, endLine: 1, codeSnippet: "c".repeat(9_000),
      body: "b".repeat(4_000) } as DiffComment;
    const fix = clampCliPrompt(buildDiffCommentPrompt(comment, "task", { chosen: chosenSkills, catalog: "c".repeat(4_000) }));
    expect(fix).toContain("END OF SKILL");
    expect(fix).toMatch(/COMMENT-[0-9a-f]{16}>>>\n[^]*# Selected skills/);
  });

  it("closes the comment block it cuts through, also in a context handoff", () => {
    const comment = { externalId: "1", author: "ayse", filePath: "a.txt", startLine: 1, endLine: 1, codeSnippet: "+new",
      body: "b".repeat(4_000) } as DiffComment;
    const prompt = buildDiffCommentPrompt(comment, "a".repeat(6_000));
    const close = /COMMENT-[0-9a-f]{16}>>>/.exec(prompt)![0];
    const handoff = buildCleanHandoffPrompt({ originalPrompt: prompt, diff: "+x", recentLines: [], reason: "Circuit breaker approved: ENOENT" });
    for (const whole of [prompt, handoff]) {
      const result = clampCliPrompt(whole, 2_000);
      expect(result.length).toBeLessThanOrEqual(2_000);
      expect(result).toContain("<<<COMMENT-");
      expect(result.endsWith(`\n...[prompt truncated]\n${close}`)).toBe(true);
    }
  });

  it("skips the audit when the diff is empty", async () => {
    const pool = { selectMembership: vi.fn(), acquireSlot: vi.fn(), releaseSlot: vi.fn() };
    const gate = new VerificationGate({ providerPool: pool as unknown as ProviderPool });
    const result = await gate.run({ task, workspace, worktreePath: process.cwd(), acpConfig: null, commandsApproved: false, diff: "\n", primaryMembershipId: "primary" });
    expect(result.audit).toBeNull();
    expect(pool.selectMembership).not.toHaveBeenCalled();
  });

  it("reads findings from fenced JSON surrounded by reviewer prose", async () => {
    const answer = 'Facts:\n```json\n{"summary":"bad","findings":[{"severity":"high","summary":"leak"}]}\n```\nDid not check: CI.';
    const fake = {
      id: "fake", binary: process.execPath,
      buildCommand: (input: AdapterRunInput) => ({ command: process.execPath, args: ["-e", `console.log(${JSON.stringify(answer)})`], cwd: input.cwd }),
      parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
    } as unknown as AdapterContract;
    const pool = { selectMembership: vi.fn().mockReturnValue(membership), acquireSlot: vi.fn(), releaseSlot: vi.fn() };
    const gate = new VerificationGate({ providerPool: pool as unknown as ProviderPool, resolveAdapter: () => fake });
    const result = await gate.run({ task, workspace, worktreePath: process.cwd(), acpConfig: null, commandsApproved: false, diff: "diff --git a/a b/a\n@@ -1 +1 @@\n-a\n+b", primaryMembershipId: "primary" });
    expect(result.audit).toMatchObject({ summary: "bad", findings: [{ severity: "high", summary: "leak" }] });
  });

  it.each([
    ["an empty agy result", "antigravity-cli", '{"event":"result","result":{"status":"SUCCESS","response":""}}', false],
    ["no output", "antigravity-cli", "", false],
    ["prose without a verdict", "codex-cli", "I could not read the repository.", false],
    ["a clean JSON verdict", "codex-cli", '{"summary":"ok","findings":[]}', true],
    ["medium and low findings", "codex-cli", '{"findings":[{"severity":"medium","summary":"m"},{"severity":"low","summary":"l"}]}',
      [{ severity: "medium", summary: "m" }, { severity: "low", summary: "l" }]],
    ["unreadable severities", "codex-cli", '{"findings":[{"severity":"Critical","summary":"RCE"},{"summary":"no grade"},"leak"]}',
      [{ severity: "high", summary: "RCE" }, { severity: "high", summary: "no grade" }, { severity: "high", summary: "leak" }]],
    ["a critical line beside a medium one", "codex-cli", "- medium: style\n- critical: RCE",
      [{ severity: "medium", summary: "style" }, { severity: "high", summary: "RCE" }]]
  ] as const)("reads the audit verdict: %s", async (_name, adapterId, output, expected) => {
    const real = getAdapter(adapterId);
    const fake = {
      id: adapterId, binary: process.execPath,
      buildCommand: (input: AdapterRunInput) => ({ command: process.execPath, args: ["-e", `console.log(${JSON.stringify(output)})`], cwd: input.cwd }),
      parseLine: (line: string, stream: "stdout" | "stderr") => real.parseLine(line, stream)
    } as unknown as AdapterContract;
    const pool = { selectMembership: vi.fn().mockReturnValue(membership), acquireSlot: vi.fn(), releaseSlot: vi.fn() };
    const gate = new VerificationGate({ providerPool: pool as unknown as ProviderPool, resolveAdapter: () => fake });
    const result = await gate.run({ task, workspace, worktreePath: process.cwd(), acpConfig: null, commandsApproved: false, diff: "diff --git a/a b/a\n@@ -1 +1 @@\n-a\n+b", primaryMembershipId: "primary" });
    expect(result.audit?.findings).toEqual(expected === true ? [] : expected === false ? [{ severity: "high", summary: "Audit returned no parseable verdict" }] : expected);
  });

  it("flags a change to .acp.yaml as risky", async () => {
    const diff = ["pkg/.acp.yaml", ".acp.yaml", "docs/my.acp.yaml"].map((file) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+b`).join("\n");
    const result = await new VerificationGate().run({ task, workspace, worktreePath: process.cwd(), acpConfig: null, commandsApproved: false, diff, primaryMembershipId: null });
    expect(result.riskyFiles).toEqual(["pkg/.acp.yaml", ".acp.yaml"]);
  });

  it("runs approved checks and sends read-only audit to a different membership", async () => {
    const calls: AdapterRunInput[] = [];
    const fake: AdapterContract = {
      id: "fake", binary: process.execPath,
      capabilities: { supportsJsonStream: false, supportsMidFlightSteering: false, supportsSessionResume: false, supportsMcpInjection: false, supportsEffortFlag: false, supportsApprovalHook: false },
      buildCommand: (input) => { calls.push(input); return { command: process.execPath, args: ["-e", "console.log(JSON.stringify({summary:'ok',findings:[]}))", "--", input.prompt], cwd: input.cwd }; },
      buildResumeCommand: () => { throw new Error("unused"); },
      parseLine: (line) => ({ type: "run.output", summary: line, data: {}, highSignal: false }),
      healthCheck: async () => ({ ok: true, version: null, error: null }),
      classifyError: () => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: "" })
    };
    const pool = { selectMembership: vi.fn().mockReturnValue(membership), acquireSlot: vi.fn(), releaseSlot: vi.fn() };
    const gate = new VerificationGate({ providerPool: pool as unknown as ProviderPool, resolveAdapter: () => fake });
    const acpConfig = AcpProjectConfigSchema.parse({ version: 1, verify: { build: [{ command: process.execPath, args: ["-e", "console.log('built')"] }] } });
    const opts = { task, workspace, worktreePath: process.cwd(), acpConfig, commandsApproved: true, diff: "diff --git a/src/auth.ts b/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1 @@\n-old\n+new", primaryMembershipId: "primary" };
    const result = await gate.run(opts);
    expect(calls[0]?.readOnly).toBe(true);
    expect(result.audit?.reviewerMembershipId).toBe("reviewer");
    expect(result.audit?.findings).toEqual([]);
    expect(result.riskyFiles).toContain("src/auth.ts");
    expect(result.diffLineCount).toBe(2);
    expect(result.checks).toMatchObject([{ name: "build", ok: true, outputTail: expect.stringContaining("built") }]);
    expect(pool.acquireSlot).toHaveBeenCalledWith("reviewer");
    expect(pool.releaseSlot).toHaveBeenCalledWith("reviewer");
    const skipped = await gate.run({ ...opts, diff: "", skipVerification: true });
    expect(skipped.checks).toEqual([]);
    const unapproved = await gate.run({ ...opts, diff: "", commandsApproved: false });
    expect(unapproved.checks).toEqual([]);
    pool.selectMembership.mockReset().mockReturnValueOnce(null).mockReturnValueOnce(membership);
    const fallback = await gate.run({ ...opts, primaryMembershipId: membership.id, skipVerification: true });
    expect(fallback.audit?.sameMembershipFallback).toBe(true);
    expect(calls.at(-1)).toMatchObject({ readOnly: true, effort: "low" });
  });

  // The first account answers as a CLI that is at its limit, every other one reviews.
  const limitedReviewer = (limited: ProviderMembershipConfig, others = ["spare"]) => {
    const codex = getAdapter("codex-cli");
    const cooled = new Set<string>();
    const built: string[] = [];
    let current = "";
    const fake = {
      id: "codex-cli", binary: process.execPath,
      buildCommand: (input: AdapterRunInput) => ({ command: process.execPath, args: ["-e", current === limited.id
        ? `console.log(${JSON.stringify('{"type":"error","message":"429 Too Many Requests: Rate limit reached. Try again in 120 seconds."}')});process.exit(1)`
        : `console.log(${JSON.stringify('{"summary":"ok","findings":[]}')})`], cwd: input.cwd }),
      parseLine: (line: string, stream: "stdout" | "stderr") => codex.parseLine(line, stream),
      classifyError: codex.classifyError.bind(codex)
    } as unknown as AdapterContract;
    const pool = {
      selectMembership: vi.fn((opts: { excludeIds?: Set<string> }) => {
        const found = [limited, ...others.map((id) => ({ ...membership, id }))].find((m) => !cooled.has(m.id) && !opts.excludeIds?.has(m.id)) ?? null;
        current = found?.id ?? "";
        return found;
      }),
      acquireSlot: vi.fn((id: string) => built.push(id)), releaseSlot: vi.fn(),
      markCooldown: vi.fn((id: string) => cooled.add(id)),
      getErrorRules: () => ({ rate_limit: ["too many requests"], auth: [], transient: [] })
    };
    return { pool, built, gate: new VerificationGate({ providerPool: pool as unknown as ProviderPool, resolveAdapter: () => fake }) };
  };
  const audited = { task, workspace, worktreePath: process.cwd(), acpConfig: null, commandsApproved: false, diff: "diff --git a/a b/a\n@@ -1 +1 @@\n-a\n+b", primaryMembershipId: "primary" };

  it("moves the audit to another account when the reviewer is at its limit, and rests that account", async () => {
    const { pool, built, gate } = limitedReviewer(membership);
    const result = await gate.run(audited);
    expect(result.audit).toMatchObject({ reviewerMembershipId: "spare", findings: [] });
    expect(pool.markCooldown).toHaveBeenCalledWith("reviewer", 120, expect.stringContaining("429"));
    expect(built).toEqual(["reviewer", "spare"]);
    expect(pool.releaseSlot).toHaveBeenCalledTimes(2);
    // The next task does not ask the limited account again.
    await gate.run(audited);
    expect(built).toEqual(["reviewer", "spare", "spare"]);
  });

  it("starts no further review once the task is being stopped", async () => {
    const { built, gate } = limitedReviewer(membership);
    const result = await gate.run({ ...audited, stopRequested: () => true });
    expect(built).toEqual(["reviewer"]);
    expect(result.audit?.findings).toEqual([{ severity: "high", summary: expect.stringContaining("Audit unavailable") }]);
  });

  it("still blocks when every account that could review is at its limit", async () => {
    const { gate } = limitedReviewer(membership, []);
    const fresh = await gate.run(audited);
    expect(fresh.audit?.findings).toEqual([{ severity: "high", summary: expect.stringContaining("Audit unavailable") }]);
  });

  it("gives check commands the task environment", async () => {
    const acpConfig = AcpProjectConfigSchema.parse({ version: 1, verify: { test: [{ command: process.execPath, args: ["-e", "console.log(process.env.ACP_PORT)"] }] } });
    const result = await new VerificationGate().run({ task, workspace, worktreePath: process.cwd(), acpConfig, commandsApproved: true, diff: "", primaryMembershipId: null, taskEnv: { ACP_PORT: "42420" } });
    expect(result.checks[0]?.outputTail).toContain("42420");
  });
});
