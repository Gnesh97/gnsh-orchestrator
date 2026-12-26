import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCliSettingsPayload, getAdapter } from "@acp/adapters";
import { loadAcpConfig, ProvidersConfigLoader, WorktreeManager } from "@acp/core";
import { SKILL_BUDGET_LIMIT, TASK_PROFILES, skillBudget, type AdapterContract, type AdapterRunInput, type CreateSpecInput, type SkillScope } from "@acp/shared";
import { CheckpointStore } from "../db/checkpoint-store.js";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { createDaemonApp } from "../server/app.js";
import { SkillService, type FrozenSkill } from "../skills/skill-service.js";
import { SpecEngine } from "../spec/spec-engine.js";
import { Checkpoints } from "./checkpoints.js";
import { ProviderPool } from "./provider-pool.js";
import { RunOrchestrator, skillDirs } from "./run-orchestrator.js";
import { clampCliPrompt, VerificationGate } from "./verification-gate.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

interface Launch { input: AdapterRunInput; args: string[]; deny: string[]; allow: string[]; resumed?: boolean }
/** `scripts` are used up first, one per launch. */
interface Agent { script: string; scripts: string[]; onLaunch?: (launch: Launch) => void }

/** The real adapter's command line is recorded; a harmless script runs in its place. */
function recorder(id: string, launches: Launch[], agent: Agent): AdapterContract {
  const real = getAdapter(id);
  const record = (input: AdapterRunInput, args: string[], resumed = false) => {
    const { deny = [], allow = [] } = input.settingsFile ? JSON.parse(fs.readFileSync(input.settingsFile, "utf8")).permissions ?? {} : {};
    const launch = { input, args, deny, allow, resumed };
    launches.push(launch);
    agent.onLaunch?.(launch);
    return { command: process.execPath, args: ["-e", agent.scripts.shift() ?? agent.script], cwd: input.cwd };
  };
  return Object.assign(Object.create(real) as AdapterContract, {
    buildCommand: (input: AdapterRunInput) => record(input, real.buildCommand(input).args),
    buildResumeCommand: (input: AdapterRunInput & { sessionId: string }) => record(input, real.buildResumeCommand(input).args, true)
  });
}

function write(dir: string, body = "", extra: Record<string, string> = {}): string {
  const name = path.basename(dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: About ${name}\n---\n${body || `Body of ${name}`}\n`);
  for (const [file, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
}

interface Options { withSkills?: boolean; script?: string; scripts?: string[]; gate?: boolean; second?: string }

function setup(adapterId = "claude-code", { withSkills = true, script = "", scripts = [], gate = false, second }: Options = {}) {
  // The machine's own CLI folders must not take part.
  for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR"]) vi.stubEnv(name, undefined);
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-run-skills-")));
  const [home, dataDir, builtin, root] = ["home", "data", "builtin", "repo"].map((name) => path.join(base, name)) as [string, string, string, string];
  for (const dir of [home, dataDir, builtin, root]) fs.mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(root, "README.md"), "init\n");
  git("add", ".");
  git("commit", "-m", "init");

  const config = path.join(base, "providers.yaml");
  const accounts = [adapterId, ...(second ? [second] : [])]
    .map((id, i) => `  - { id: m${i + 1}, adapter: ${id}, label: M${i + 1}, binary: x, priority: ${i + 1}, maxConcurrent: 1 }\n`).join("");
  fs.writeFileSync(config, `version: 1\nmemberships:\n${accounts}errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`);
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const loader = new ProvidersConfigLoader(config);
  const providerPool = new ProviderPool(repo, loader);
  const launches: Launch[] = [];
  const agent: Agent = { script, scripts };
  const resolveAdapter = (id: string) => recorder(id, launches, agent);
  const skillsFile = path.join(base, "skills.yaml");
  fs.writeFileSync(skillsFile, "version: 1\nskills:\n  - { id: house, profiles: [quick_fix], keywords: [], instructions: House rules }\nmcpTools: {}\n");
  const skills = new SkillService({ repo, providerPool, dataDir, builtinDir: builtin, home });
  const store = new CheckpointStore(db);
  const newOrchestrator = () => new RunOrchestrator({
    repo, providerPool, dataDir, resolveAdapter, skillsFile,
    checkpoints: new Checkpoints({ store }),
    getMcpEndpoint: () => ({ baseUrl: "http://127.0.0.1:1", token: "t".repeat(64) }),
    worktreeManager: new WorktreeManager(),
    verificationGate: gate ? new VerificationGate({ providerPool, resolveAdapter }) : undefined,
    skills: withSkills ? skills : undefined
  });
  const orchestrator = newOrchestrator();
  const ws = repo.createWorkspace({ name: "demo", rootPath: root, mainBranch: "main" });
  cleanups.push(async () => {
    await orchestrator.stopAll();
    db.close();
    loader.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const settled = (taskId: string) =>
    vi.waitFor(() => expect(["queued", "running", "verifying"]).not.toContain(repo.getTask(taskId)!.status), { timeout: 20_000 });
  return { home, dataDir, builtin, repo, providerPool, skills, orchestrator, ws, launches, resolveAdapter, settled, agent, store, newOrchestrator,
    global: path.join(dataDir, "skills") };
}

const ref = (name: string, scope: SkillScope = "global") => ({ scope, name });
const PREFIX = TASK_PROFILES.quick_fix.promptPrefix;

describe("test commands of a run", () => {
  const command = (name: string, ...args: string[]) => ({ command: name, args, timeoutSec: 60 });
  const verify = { build: [command("make")], test: [command("node", "test.mjs"), command("sh", "-c", "a && b"), command("pytest", "*")] };

  async function launch(approved: boolean, profile: "quick_fix" | "cross_review" = "quick_fix", { prompt = "do it", script = "" } = {}) {
    const f = setup("claude-code", { script });
    fs.writeFileSync(path.join(f.ws.rootPath, ".acp.yaml"), JSON.stringify({ version: 1, verify }));
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "config"], { cwd: f.ws.rootPath });
    const ws = f.repo.updateWorkspaceAcpConfig(f.ws.id, loadAcpConfig(f.ws.rootPath), approved)!;
    const { task } = await f.orchestrator.startTask(ws, prompt, { profile });
    return { ...f.launches[0]!, f, task };
  }

  it("lets the agent run the approved test commands, and only those", async () => {
    const { allow, input } = await launch(true);
    // Not the build, and nothing a rule or a shell would read as more than the command.
    expect(allow).toEqual(["Bash(node test.mjs)", "PowerShell(node test.mjs)"]);
    expect(input.prompt).toContain("- node test.mjs");
    expect(input.prompt).not.toContain("pytest");
  });

  it.each([
    ["a test script", '{"scripts":{"test":"node test.mjs"}}', ["Bash(npm test)", "PowerShell(npm test)"]],
    ["no test script", '{"scripts":{"build":"tsc"}}', []],
    ["a broken package.json", "{", []]
  ])("allows npm test without .acp.yaml only for %s", async (_, packageJson, expected) => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "package.json"), packageJson);
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "package"], { cwd: f.ws.rootPath });
    await f.orchestrator.startTask(f.ws, "do it");
    expect(f.launches[0]!.allow).toEqual(expected);
  });

  it("looks for the test script in the branch tasks start from, not in the checkout", async () => {
    const f = setup();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: f.ws.rootPath });
    fs.writeFileSync(path.join(f.ws.rootPath, "package.json"), '{"scripts":{"test":"node test.mjs"}}');
    git("add", ".");
    git("commit", "-m", "package");
    git("checkout", "-b", "other");
    git("rm", "package.json");
    git("commit", "-m", "no package");
    await f.orchestrator.startTask(f.ws, "do it");
    expect(f.launches[0]!.allow).toContain("Bash(npm test)");
  });

  it.each(["antigravity-cli", "claude-code"])("tells only agy to read files without the shell (%s)", async (id) => {
    const f = setup(id);
    await f.orchestrator.startTask(f.ws, "do it");
    expect(f.launches[0]!.input.prompt.includes("not with shell commands")).toBe(id === "antigravity-cli");
  });

  it("keeps the commands in a prompt that is cut", async () => {
    const { input } = await launch(true, "quick_fix", { prompt: "t".repeat(40_000) });
    expect(input.prompt).toContain("prompt truncated");
    expect(input.prompt.endsWith("- node test.mjs")).toBe(true);
    expect(clampCliPrompt(input.prompt)).toBe(input.prompt);
  });

  it("stops allowing a command that has left .acp.yaml since the task started", async () => {
    const { f, task } = await launch(true, "quick_fix", { script: "setInterval(() => {}, 1000)" });
    fs.writeFileSync(path.join(f.ws.rootPath, ".acp.yaml"), JSON.stringify({ version: 1 }));
    await f.orchestrator.steerTask(task.id, "go on");
    expect(f.launches[1]!.allow).toEqual([]);
  });

  it.each([["without approval", false, "quick_fix"], ["in a read-only run", true, "cross_review"]] as const)(
    "allows nothing %s", async (_, approved, profile) => {
      const { allow, input } = await launch(approved, profile);
      expect(allow).toEqual([]);
      expect(input.prompt).not.toContain("# Tests");
    });
});

describe("skills of a run", () => {
  it("puts chosen skills in full before the catalog", async () => {
    const f = setup();
    write(path.join(f.global, "mine"));
    write(path.join(f.builtin, "other"));

    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });

    const { prompt } = f.launches[0]!.input;
    const order = [`${PREFIX}do it`, "# Selected skills", "Body of mine", "# Available skills", "- other: About other", "# Skills\nHouse rules"].map((part) => prompt.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // It is there in full, so it is not offered again.
    expect(prompt).not.toContain("- mine:");

    const saved = f.repo.skills.listRunSkills(run.id);
    expect(saved).toMatchObject([{ ...ref("mine"), selected: true }, { ...ref("other", "builtin"), selected: false }]);
    expect(f.repo.skills.listTaskSkills(task.id)).toEqual([{ ...ref("mine"), hash: saved[0]!.hash }]);
    const events = f.repo.listEventsByTask(task.id).filter((e) => e.type === "skill.selected");
    expect(events).toMatchObject([{ runId: run.id, payload: { name: "mine" } }]);
  });

  it("lists only names and descriptions of the others", async () => {
    const f = setup();
    write(path.join(f.global, "one"), "SECRET SAUCE");
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it");
    const { prompt } = f.launches[0]!.input;
    expect(prompt).toContain("- one: About one");
    expect(prompt).not.toContain("SECRET SAUCE");
    expect(prompt).not.toContain("# Selected skills");
    expect(f.repo.skills.listRunSkills(run.id)).toMatchObject([{ name: "one", selected: false }]);
    expect(f.repo.skills.listTaskSkills(task.id)).toEqual([]);
    expect(f.repo.listEventsByTask(task.id).some((e) => e.type === "skill.selected")).toBe(false);
  });

  it("refuses to start when the chosen skills do not fit", async () => {
    const f = setup();
    write(path.join(f.global, "big"), "x".repeat(SKILL_BUDGET_LIMIT));
    const message = "The chosen skills do not fit. Remove one or shorten the task.";
    const options = { skills: [ref("big")] };

    await expect(f.orchestrator.startTask(f.ws, "do it", options)).rejects.toMatchObject({ code: "BAD_REQUEST", message });
    await expect(f.orchestrator.startTask(f.ws, "do it", { skills: [ref("gone")] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const preview = await f.orchestrator.previewDryRun(f.ws, { prompt: "do it", ...options });
    expect(preview.warnings).toContain(`The task will not start. ${message}`);
    expect(f.providerPool.listStates()[0]!.activeRuns).toBe(0);

    // Also when every account is busy: it must not wait only to fail later.
    f.providerPool.acquireSlot("m1");
    await expect(f.orchestrator.startOrQueue(f.ws, "do it", options)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(f.repo.listTasks()).toEqual([]);
    expect(f.launches).toEqual([]);
  });

  it("accepts exactly what the composer counts as fitting", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), 'a "quoted" body', { "notes.md": "n" });
    const listed = (await f.skills.list(f.ws.id)).skills;
    const used = skillBudget({ profile: "quick_fix", task: "", skills: listed }).used;
    const task = "t".repeat(SKILL_BUDGET_LIMIT - used);
    expect(skillBudget({ profile: "quick_fix", task, skills: listed }).over).toBe(false);

    await expect(f.orchestrator.startTask(f.ws, `${task}t`, { skills: [ref("mine")] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await f.orchestrator.startTask(f.ws, task, { skills: [ref("mine")] });

    const { prompt } = f.launches[0]!.input;
    expect(prompt).toContain('a "quoted" body');
    expect(prompt).toContain("notes.md\nRead one with get_skill_file");
  });

  it.each(["claude-code", "antigravity-cli"])("gives no CLI write access to skill folders (%s)", async (id) => {
    const f = setup(id);
    const dotfiles = write(path.join(f.home, "dotfiles", "linked"));
    const cliRoot = path.join(f.home, ".agents", "skills");
    fs.mkdirSync(cliRoot, { recursive: true });
    fs.symlinkSync(dotfiles, path.join(cliRoot, "linked"), process.platform === "win32" ? "junction" : "dir");

    await f.orchestrator.startTask(f.ws, "do it");

    const { deny } = f.launches[0]!;
    const folders = [f.global, path.join(f.dataDir, "skill-snapshots"), path.join(f.dataDir, "skills-backup"), f.builtin, cliRoot,
      path.join(f.home, ".claude", "skills"), path.join(f.home, ".codex", "skills"), path.join(f.home, ".gemini", "skills"), dotfiles];
    for (const folder of folders) {
      // As the CLI wants it: Claude Code gets C:\x as //c/x.
      const { deny: rules } = buildCliSettingsPayload(id, [], undefined, [folder])!.permissions as { deny: string[] };
      expect(rules.some((rule) => /^(Edit|write_file)\(.*\/\*\*\)$/.test(rule)), folder).toBe(true);
      expect(deny, folder).toEqual(expect.arrayContaining(rules));
      // A read rule would also win over the folders the run may read.
      const reads = rules.map((rule) => rule.replace(/^Edit/, "Read").replace(/^write_file/, "read_file"));
      expect(deny.filter((rule) => reads.includes(rule)), folder).toEqual([]);
    }
  });

  it.each(["claude-code", "antigravity-cli"])("gives claude and agy only this run's snapshot folders (%s)", async (id) => {
    const f = setup(id);
    write(path.join(f.global, "mine"));
    write(path.join(f.global, "other"));
    write(path.join(f.global, "off"));
    await f.skills.resolve([ref("off")], f.ws);
    f.skills.setEnabled(ref("off"), null, false);

    const { run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });

    const { args } = f.launches[0]!;
    const added = args.filter((_, i) => args[i - 1] === "--add-dir");
    const root = path.join(f.dataDir, "skill-snapshots");
    expect(fs.readdirSync(root)).toHaveLength(3);
    expect(added).toEqual(f.repo.skills.listRunSkills(run.id).map((s) => path.join(root, s.hash)));
    expect(added).toHaveLength(2);
  });

  it("keeps the skill folders from filling the command line", async () => {
    const f = setup();
    for (let i = 0; i < 80; i++) write(path.join(f.global, `s-${i}`));
    write(path.join(f.global, "zz-chosen"));
    const { run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("zz-chosen")] });
    const { addDirs } = f.launches[0]!.input;
    const saved = f.repo.skills.listRunSkills(run.id);
    expect(saved).toHaveLength(81);
    expect(addDirs!.join(" ").length).toBeLessThan(6_000);
    expect(path.basename(addDirs![0]!)).toBe(saved[0]!.hash);
    expect(saved[0]!.name).toBe("zz-chosen");
  }, 30_000);

  it("gives up the folders of the least important skills first", () => {
    const skill = (name: string, scope: SkillScope): FrozenSkill =>
      ({ name, scope, hash: name, dir: `/${name}/${"d".repeat(1_900)}`, body: "", files: [], cost: 0 });
    const dirs = skillDirs([skill("chosen", "builtin")], [skill("a", "builtin"), skill("b", "cli"), skill("c", "global"), skill("d", "project")]);
    expect(dirs.map((dir) => dir.split("/")[1])).toEqual(["chosen", "d", "c"]);
  });

  it("a task without skills has the same prompt as before apart from the catalog", async () => {
    const before = setup("claude-code", { withSkills: false });
    const after = setup();
    const empty = setup();
    write(path.join(after.global, "one"));
    for (const f of [before, after, empty]) await f.orchestrator.startTask(f.ws, "do it");
    const [old, now, none] = [before, after, empty].map((f) => f.launches[0]!.input) as [AdapterRunInput, AdapterRunInput, AdapterRunInput];
    expect(old.prompt).toBe(`${PREFIX}do it\n\n# Skills\nHouse rules`);
    expect(none.prompt).toBe(old.prompt);
    expect(now.prompt).toContain("# Available skills");
    expect(now.prompt.replace(/# Available skills[^]*?\n\n(?=# Skills)/, "")).toBe(old.prompt);
    expect(old.addDirs).toBeUndefined();
  });

  it("starts without a catalog when the skills cannot be listed", async () => {
    const f = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(f.skills, "catalogFor").mockRejectedValue(new Error("EIO"));
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    expect(f.launches[0]!.input.prompt).not.toContain("# Available skills");
    expect(f.repo.listEventsByTask(task.id).find((e) => e.type === "task.warning")?.payload.summary).toContain("could not be listed");
  });

  it("reviewer and spec passes get no catalog", async () => {
    const f = setup("claude-code", { gate: true, script: "require('fs').writeFileSync('new.txt', 'x')" });
    write(path.join(f.global, "one"));
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await f.settled(task.id);
    expect(f.launches).toHaveLength(2);
    expect(f.launches[0]!.input.prompt).toContain("# Available skills");
    expect(f.launches[1]!.input.prompt).toContain("read-only independent auditor");

    const spec = new SpecEngine({ repo: f.repo, providerPool: f.providerPool, dataDir: f.dataDir, resolveAdapter: f.resolveAdapter });
    cleanups.push(() => spec.stop());
    spec.start(f.ws, { request: "Plan a thing" } as CreateSpecInput);
    await vi.waitFor(() => expect(f.launches).toHaveLength(3), { timeout: 20_000 });
    for (const { input } of f.launches.slice(1)) {
      expect(input.prompt).not.toContain("Available skills");
      expect(input.addDirs).toBeUndefined();
    }
  });
});

const RATE_LIMITED = "require('fs').writeFileSync('partial.txt', 'half'); console.error('429 rate limit'); process.exitCode = 1;";
const says = (event: object) => `console.log(${JSON.stringify(JSON.stringify(event))});`;
const SESSION = says({ type: "system", subtype: "init", session_id: "sess-1" });
const HANGS = `${SESSION} setInterval(() => {}, 1000);`;
const CHOSEN = "# Selected skills";
const DIFF = "## Current Worktree Diff";

describe("skills of a continued task", () => {
  const edit = (dir: string) => write(dir, "EDITED BODY");
  const drop = (dir: string) => fs.rmSync(dir, { recursive: true });
  const warnings = (f: ReturnType<typeof setup>, taskId: string) =>
    f.repo.listEventsByTask(taskId).filter((e) => e.type === "task.warning").map((e) => String(e.payload.summary));
  const added = (f: ReturnType<typeof setup>, taskId: string) =>
    f.repo.listEventsByTask(taskId).filter((e) => e.type === "skill.selected").map((e) => e.payload.name);
  const hasSession = (f: ReturnType<typeof setup>, taskId: string) =>
    vi.waitFor(() => expect(f.repo.listTaskRuns(taskId)[0]?.externalSessionId).toBe("sess-1"), { timeout: 20_000 });

  it("passes chosen skills on to the new CLI of a failover", async () => {
    const f = setup("claude-code", { second: "codex-cli", scripts: [RATE_LIMITED] });
    write(path.join(f.global, "mine"));
    write(path.join(f.global, "other"));
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);

    const { prompt } = f.launches[1]!.input;
    const order = ["do it", CHOSEN, "Body of mine", "# Available skills", "- other: About other", "House rules", DIFF].map((part) => prompt.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(prompt).not.toContain("- mine:");
    const run = f.repo.listTaskRuns(task.id)[1]!;
    expect(f.repo.skills.listRunSkills(run.id)).toMatchObject([{ name: "mine", selected: true }, { name: "other", selected: false }]);
    expect(added(f, task.id)).toEqual(["mine"]);
  });

  it.each([["edited", edit], ["deleted", drop]])("uses the frozen text after the skill was %s", async (_how, change) => {
    const f = setup("claude-code", { second: "codex-cli", scripts: [RATE_LIMITED] });
    const dir = write(path.join(f.global, "mine"));
    f.agent.onLaunch = () => { if (f.launches.length === 1) change(dir); };
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    expect(f.launches[1]!.input.prompt).toContain("Body of mine");
    expect(f.launches[1]!.input.prompt).not.toContain("EDITED BODY");
    expect(warnings(f, task.id)).toEqual([]);
  });

  it.each([true, false])("never uses a frozen copy that was changed (original still there: %s)", async (original) => {
    const f = setup("claude-code", { second: "codex-cli", scripts: [RATE_LIMITED] });
    const dir = write(path.join(f.global, "mine"));
    f.agent.onLaunch = ({ input }) => {
      if (f.launches.length > 1) return;
      if (!original) drop(dir);
      fs.appendFileSync(path.join(input.addDirs![0]!, "SKILL.md"), "INJECTED");
    };
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const { prompt, addDirs } = f.launches[1]!.input;
    expect(prompt).not.toContain("INJECTED");
    expect(prompt.includes("Body of mine")).toBe(original);
    expect(addDirs).toHaveLength(original ? 1 : 0);
    for (const folder of addDirs!) expect(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8")).not.toContain("INJECTED");
    expect(warnings(f, task.id)).toEqual(original ? [] : [expect.stringContaining("mine")]);
    expect(f.repo.getTask(task.id)!.status).toBe("done");
  });

  it("a refused rewind asks to shorten the new message", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), "x".repeat(9_000));
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);

    await expect(f.orchestrator.rewind(f.store.listByTask(task.id)[0]!.id, { prompt: "y".repeat(20_000) })).rejects
      .toMatchObject({ code: "BAD_REQUEST", message: "The chosen skills do not fit. Shorten the new message." });
    expect(f.repo.listTasks()).toHaveLength(1);
  });

  it("rewind and comment fixes keep the task's skills", async () => {
    const f = setup();
    const dir = write(path.join(f.global, "mine"));
    write(path.join(f.global, "other"));
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    edit(dir);

    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "again" });
    await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const fix = f.launches[1]!.input.prompt;
    const order = ["again", "Body of mine", "- other: About other", "Original task, for background"].map((part) => fix.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));

    const { task: next } = await f.orchestrator.rewind(f.store.listByTask(task.id)[0]!.id, { prompt: "other way" });
    await f.settled(next.id);
    expect(f.launches[2]!.input.prompt).toContain("Body of mine");
    expect(f.repo.skills.listTaskSkills(next.id)).toEqual(f.repo.skills.listTaskSkills(task.id));
    expect(added(f, next.id)).toEqual(["mine"]);
  });

  it("a queued task keeps its skills", async () => {
    const f = setup();
    const dir = write(path.join(f.global, "mine"));
    f.providerPool.acquireSlot("m1");
    const { task, run } = await f.orchestrator.startOrQueue(f.ws, "do it", { skills: [ref("mine")] });
    expect(run).toBeNull();
    const pins = f.repo.skills.listTaskSkills(task.id);
    expect(pins).toMatchObject([ref("mine")]);
    drop(dir);
    f.providerPool.releaseSlot("m1");

    const [waiting] = f.orchestrator.waitingTasks(f.ws.id);
    await f.orchestrator.startTask(f.ws, task.prompt, { ...waiting!.options, taskId: task.id });
    expect(f.launches[0]!.input.prompt).toContain("Body of mine");
    expect(f.repo.skills.listTaskSkills(task.id)).toEqual(pins);
    expect(added(f, task.id)).toEqual(["mine"]);
  });

  it("does not leave a task waiting for an account that got free while its skills were read", async () => {
    const f = setup();
    write(path.join(f.global, "mine"));
    f.providerPool.acquireSlot("m1");
    const resolve = f.skills.resolve.bind(f.skills);
    vi.spyOn(f.skills, "resolve").mockImplementation(async (...args) => {
      const found = await resolve(...args);
      if (args[0].length && f.providerPool.listStates()[0]!.activeRuns) f.providerPool.releaseSlot("m1");
      return found;
    });
    const { task, run } = await f.orchestrator.startOrQueue(f.ws, "do it", { skills: [ref("mine")] });
    expect(run).not.toBeNull();
    expect(f.launches[0]!.input.prompt).toContain("Body of mine");
    expect(added(f, task.id)).toEqual(["mine"]);
  });

  it("keeps a chosen skill whole beside a very long approval text", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), `${"x".repeat(20_000)} END OF SKILL`);
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", `Looped: ${'"long" '.repeat(4_000)}`, {});
    await f.orchestrator.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[1]!.input.prompt);
    expect(prompt).toContain("Circuit breaker approved: Looped");
    expect(prompt).toContain("## Original Task\ndo it");
    expect(prompt).toContain("END OF SKILL");
  });

  it("the next CLI gets its own catalog", async () => {
    const f = setup("claude-code", { second: "codex-cli", scripts: [RATE_LIMITED] });
    const ofClaude = write(path.join(f.home, ".claude", "skills", "of-claude"));
    const ofCodex = write(path.join(f.home, ".codex", "skills", "of-codex"));
    for (const dir of [ofClaude, ofCodex]) await f.skills.choose(dir, "keep");
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await f.settled(task.id);
    const [first, second] = f.launches.map((l) => l.input.prompt) as [string, string];
    expect(first).toContain("- of-codex:");
    expect(first).not.toContain("- of-claude:");
    expect(second).toContain("- of-claude:");
    expect(second).not.toContain("- of-codex:");
    expect(f.repo.skills.listRunSkills(f.repo.listTaskRuns(task.id)[1]!.id).map((s) => s.name)).toEqual(["of-claude"]);
  });

  it("a resumed session gets only the skills that the note adds, and keeps what it was offered", async () => {
    const f = setup("claude-code", { scripts: [HANGS, HANGS] });
    write(path.join(f.global, "mine"));
    write(path.join(f.global, "late"));
    const other = write(path.join(f.global, "other"));
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await hasSession(f, task.id);
    const offered = f.repo.skills.listRunSkills(run.id).find((s) => s.name === "other")!;
    edit(other);

    const second = await f.orchestrator.steerTask(task.id, "faster", [ref("late")]);
    const { input, resumed } = f.launches[1]!;
    expect(resumed).toBe(true);
    expect(input.prompt).toMatch(/^faster\n\n# Selected skills/);
    expect(input.prompt).toContain("Body of late");
    expect(input.prompt).not.toContain("Body of mine");
    expect(input.prompt).not.toContain("# Available skills");
    expect(f.repo.skills.listTaskSkills(task.id).map((s) => s.name)).toEqual(["mine", "late"]);
    expect(f.repo.skills.listRunSkills(second.runId)).toMatchObject([
      { name: "mine", selected: true }, { name: "late", selected: true }, { name: "other", hash: offered.hash, selected: false }]);
    expect(added(f, task.id)).toEqual(["mine", "late"]);

    await vi.waitFor(() => expect(f.repo.listTaskRuns(task.id)[1]?.externalSessionId).toBe("sess-1"), { timeout: 20_000 });
    await f.orchestrator.steerTask(task.id, "slower");
    expect(f.launches[2]!.input.prompt).toBe("slower");
  });

  it("a note's skill replaces the task's skill of the same name", async () => {
    const f = setup("claude-code", { scripts: [HANGS] });
    write(path.join(f.builtin, "foo"), "OLD FOO");
    write(path.join(f.global, "foo"), "NEW FOO");
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("foo", "builtin")] });
    await hasSession(f, task.id);

    const second = await f.orchestrator.steerTask(task.id, "go", [ref("foo")]);

    expect(f.launches[1]!.input.prompt).toContain("NEW FOO");
    expect(f.repo.skills.listTaskSkills(task.id)).toMatchObject([ref("foo")]);
    expect(f.repo.skills.listRunSkills(second.runId)).toMatchObject([{ ...ref("foo"), selected: true }]);
  });

  it("refuses a note whose skills do not fit, and the run goes on", async () => {
    const f = setup("claude-code", { scripts: [HANGS] });
    write(path.join(f.global, "big"), "x".repeat(SKILL_BUDGET_LIMIT));
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await hasSession(f, task.id);
    for (const name of ["big", "gone"]) {
      await expect(f.orchestrator.steerTask(task.id, "go", [ref(name)])).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(f.launches).toHaveLength(1);
    expect(f.repo.getTask(task.id)!.status).toBe("running");
    expect(f.repo.skills.listTaskSkills(task.id)).toEqual([]);
  });

  it("an approval after a restart keeps the skills, also beside a larger context", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), `${"x".repeat(9_000)} END OF SKILL`);
    write(path.join(f.global, "other"));
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", "Cannot find module './x'", {});
    // Nothing of the first run is in memory here.
    const restarted = f.newOrchestrator();
    cleanups.push(() => restarted.stopAll());
    await restarted.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const { prompt } = f.launches[1]!.input;
    expect(prompt).toContain("END OF SKILL");
    expect(prompt).toContain("- other: About other");
    expect(prompt).toContain(DIFF);
    expect(prompt).toContain("# Repository Context");
  });

  it("keeps the review comment whole beside long skills, and refuses a fix that has no room for it", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), `${"x".repeat(18_000)} END OF SKILL`);
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const at = { taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, codeSnippet: `CODE ${"c".repeat(3_900)}` };

    const fits = f.repo.createDiffComment({ ...at, body: `${"b".repeat(2_500)} END OF COMMENT` });
    await f.orchestrator.runDiffCommentFix(task.id, fits.id);
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[1]!.input.prompt);
    for (const part of ["END OF COMMENT", "CODE ccc", "END OF SKILL"]) expect(prompt).toContain(part);

    const status = f.repo.getTask(task.id)!.status;
    const tooLong = f.repo.createDiffComment({ ...at, body: '"'.repeat(4_000) });
    await expect(f.orchestrator.runDiffCommentFix(task.id, tooLong.id)).rejects
      .toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("comment does not fit") });
    expect(f.launches).toHaveLength(2);
    expect(f.repo.getDiffComment(tooLong.id)!.status).toBe("open");
    expect(f.repo.getTask(task.id)!.status).toBe(status);
    expect(f.providerPool.getState("m1")!.activeRuns).toBe(0);
  });

  it("keeps the review comment in an approved recovery with a larger context", async () => {
    const f = setup();
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await f.settled(task.id);
    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1,
      codeSnippet: "c".repeat(4_000), body: `${"b".repeat(3_900)} END OF COMMENT` });
    const { run } = await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", `Cannot find module ${"r".repeat(3_900)}`, {});
    await f.orchestrator.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[2]!.input.prompt);
    expect(prompt).toContain("END OF COMMENT");
    expect(prompt).toContain("# Repository Context");
  });

  it.each([false, true])("keeps the larger context beside the long task of a comment fix (chosen skills: %s)", async (chosen) => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "AGENTS.md"), `REPO RULES ${"r".repeat(chosen ? 1_000 : 6_000)}\n`);
    fs.writeFileSync(path.join(f.ws.rootPath, "code.txt"), "frobnicate MATCHED FILE\n");
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "rules"], { cwd: f.ws.rootPath });
    write(path.join(f.global, "mine"), `${"x".repeat(4_000)} END OF SKILL`);
    const { task } = await f.orchestrator.startTask(f.ws, `do it ${"long task ".repeat(1_900)}`, { skills: chosen ? [ref("mine")] : [] });
    await f.settled(task.id);
    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1,
      codeSnippet: "c".repeat(1_000), body: "frobnicate END OF COMMENT" });
    const { run } = await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", "Cannot find module './x'", {});
    // Nothing of the first run is in memory here.
    const restarted = f.newOrchestrator();
    cleanups.push(() => restarted.stopAll());
    await restarted.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[2]!.input.prompt);
    const parts = ["END OF COMMENT", "Original task, for background: do it", "REPO RULES", "MATCHED FILE", ...(chosen ? ["END OF SKILL"] : [])];
    for (const part of parts) expect(prompt).toContain(part);
  });

  it("searches the repository for the words of the reviewer, not for the headings around them", async () => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "about.txt"), "inline diff review target file\n");
    fs.writeFileSync(path.join(f.ws.rootPath, "code.txt"), "frobnicate\n");
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "files"], { cwd: f.ws.rootPath });
    const { task } = await f.orchestrator.startTask(f.ws, "do it");
    await f.settled(task.id);
    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "Rename frobnicate" });
    const { run } = await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", "Cannot find module './x'", {});
    const restarted = f.newOrchestrator();
    cleanups.push(() => restarted.stopAll());
    await restarted.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const { prompt } = f.launches[2]!.input;
    expect(prompt).toContain("## code.txt");
    expect(prompt).not.toContain("## about.txt");
  });

  it("searches for the name of the reviewed file when the comment has no words to search for", async () => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "index.txt"), "see README.md\n");
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "files"], { cwd: f.ws.rootPath });
    const { task } = await f.orchestrator.startTask(f.ws, "one two three four five six seven eight nine ten");
    await f.settled(task.id);
    const comment = f.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "Fix it" });
    const { run } = await f.orchestrator.runDiffCommentFix(task.id, comment.id);
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", "Cannot find module './x'", {});
    const restarted = f.newOrchestrator();
    cleanups.push(() => restarted.stopAll());
    await restarted.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    expect(f.launches[2]!.input.prompt).toContain("## index.txt");
  });

  it("saves no comment whose fix is refused for its length", async () => {
    const f = setup();
    write(path.join(f.global, "mine"), "x".repeat(18_000));
    const { task } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const token = "c".repeat(64);
    const { app } = createDaemonApp({ repo: f.repo, orchestrator: f.orchestrator, worktreeManager: new WorktreeManager(), token, dataDir: f.dataDir });
    const send = (triggerFix: boolean) => app.request(`http://127.0.0.1:4000/api/tasks/${task.id}/comments`, {
      method: "POST", headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filePath: "README.md", startLine: 1, endLine: 1, body: '"'.repeat(4_000), triggerFix })
    });
    const refused = await send(true);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("comment does not fit");
    expect(f.repo.listDiffComments(task.id)).toEqual([]);
    // As a note it needs no room.
    expect((await send(false)).status).toBe(201);
    expect(f.launches).toHaveLength(1);
  });

  it("starts no worker once a stop came in while the skills were read", async () => {
    const f = setup();
    const readOnlyPaths = f.skills.readOnlyPaths.bind(f.skills);
    let stopped: Promise<boolean> | undefined;
    vi.spyOn(f.skills, "readOnlyPaths").mockImplementationOnce(async () => {
      stopped = f.orchestrator.stopTask(f.repo.listTasks()[0]!.id);
      return readOnlyPaths();
    });

    await expect(f.orchestrator.startTask(f.ws, "do it")).rejects.toMatchObject({ code: "STOPPED" });
    await stopped;
    expect(f.launches).toHaveLength(0);
    const [first] = f.repo.listTasks();
    expect(first).toMatchObject({ status: "failed", worktreePath: null });
    expect(f.repo.listTaskRuns(first!.id)).toEqual([]);
    expect(f.providerPool.getState("m1")!.activeRuns).toBe(0);
  });

  it("leaves a queued task queued when the service stops while its skills are read", async () => {
    const f = setup();
    f.providerPool.acquireSlot("m1");
    const { task } = await f.orchestrator.startOrQueue(f.ws, "do it", {});
    f.providerPool.releaseSlot("m1");
    let stopped: Promise<void> | undefined;
    vi.spyOn(f.skills, "readOnlyPaths").mockImplementationOnce(async () => {
      stopped = f.orchestrator.stopAll();
      return [];
    });
    const [waiting] = f.orchestrator.waitingTasks(f.ws.id);
    await expect(f.orchestrator.startTask(f.ws, task.prompt, { ...waiting!.options, taskId: task.id })).rejects.toMatchObject({ code: "STOPPED" });
    await stopped;
    expect(f.launches).toHaveLength(0);
    expect(f.repo.getTask(task.id)!.status).toBe("queued");
  });

  it("keeps the larger context of an approved recovery beside long skills", async () => {
    const f = setup();
    fs.writeFileSync(path.join(f.ws.rootPath, "AGENTS.md"), "REPO RULES\n");
    execFileSync("git", ["add", "."], { cwd: f.ws.rootPath });
    execFileSync("git", ["commit", "-m", "rules"], { cwd: f.ws.rootPath });
    write(path.join(f.global, "mine"), `${"x".repeat(20_000)} END OF SKILL`);
    for (let i = 0; i < 40; i++) write(path.join(f.global, `other-${i}`));
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it", { skills: [ref("mine")] });
    await f.settled(task.id);
    const item = f.orchestrator.openInbox(task.id, run.id, "doom_loop", "t", `Cannot find module './x' ${"r".repeat(3_900)}`, {});
    await f.orchestrator.resolveInboxItem(item.id, "approved");
    await f.settled(task.id);
    const prompt = clampCliPrompt(f.launches[1]!.input.prompt);
    for (const part of ["Cannot find module", "## Original Task\ndo it", "END OF SKILL", "# Repository Context", "REPO RULES"]) expect(prompt).toContain(part);
  });

  it("tells the MCP server which run asks, and records a skill read by path once", async () => {
    const f = setup();
    write(path.join(f.global, "one"));
    f.agent.onLaunch = ({ input }) => {
      const read = says({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: path.join(input.addDirs![0]!, "SKILL.md") } }] } });
      f.agent.scripts = [read + read];
    };
    const { task, run } = await f.orchestrator.startTask(f.ws, "do it");
    const url = new URL(f.launches[0]!.input.mcpBridge!.env.ACP_MCP_URL!);
    expect(url.searchParams.get("runId")).toBe(run.id);
    await f.settled(task.id);
    const used = f.repo.listEventsByTask(task.id).filter((e) => e.type === "skill.used");
    expect(used).toMatchObject([{ runId: run.id, payload: { name: "one" } }]);
  });
});
