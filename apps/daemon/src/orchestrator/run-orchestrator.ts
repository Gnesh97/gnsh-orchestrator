import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  AcpProjectConfigSchema,
  MAX_PROMPT_CHARS,
  promptCost,
  skillBudget,
  TASK_PROFILES,
  type AcpProjectConfig,
  type AdapterMcpBridgeConfig,
  type AdapterContract,
  type Artifact,
  type ContextSummary,
  type DiffComment,
  type DryRunPreview,
  type EffortLevel,
  type ErrorRules,
  type EvidenceBundlePayload,
  type EventType,
  type InboxItem,
  type ModelTier,
  type ParsedAdapterEvent,
  type ProviderMembershipConfig,
  type ResolveInboxInput,
  type RewindInput,
  type RoutingDecision,
  type RoutingOverride,
  type SkillRef,
  type SkillRegistry,
  type Task,
  type TaskProfileId,
  type TaskRun,
  type Workspace,
  type WsServerMessage
} from "@acp/shared";
import { buildCliSettingsPayload, EFFORT_ORDER, getAdapter, readCodexRollout } from "@acp/adapters";
import {
  allocatePortBlock,
  buildTaskEnv,
  bySkillScope,
  childEnv,
  classifyEscalation,
  compileContext,
  computeRoutingSignals,
  killLeftovers,
  killProcessTree,
  loadAcpConfig,
  removeFolder,
  resolveExecutable,
  loadSkillRegistry,
  routeTask2D,
  scrubSecretsAndPii,
  selectedBlock,
  selectMcpTools,
  selectSkills,
  spawnProcess,
  verifyCommitExists,
  WorktreeBootstrapManager,
  type RoutingConfigLoader,
  type WorktreeManager
} from "@acp/core";
import { scopeMcpToken } from "../server/auth-middleware.js";
import type { DaemonRepository } from "../db/repository.js";
import type { SkillPin } from "../db/skill-db.js";
import { recordSkillUse, skillsReadByEvent } from "../mcp/skill-tools.js";
import { resolveConfigDir, resolveDefaultsDir } from "../paths.js";
import type { FrozenSkill, SkillCatalog, SkillService } from "../skills/skill-service.js";
import { JsonlLogWriter } from "../storage/jsonl-logger.js";
import { buildCleanHandoffPrompt, CUT_MARK, fit } from "./clean-handoff.js";
import { buildDiffCommentPrompt, commentFits, type CommentText } from "./diff-comment-prompt.js";
import type { Playbooks } from "./playbooks.js";
import type { Checkpoints } from "./checkpoints.js";
import { codexEnv, codexHomeOf, type ProviderPool } from "./provider-pool.js";
import { CircuitBreaker, detectCriticalAction } from "./circuit-breaker.js";
import { clampCliPrompt, type VerificationGate } from "./verification-gate.js";

export { clampCliPrompt } from "./verification-gate.js";

const MAX_RECENT_LINES = 25;
const MAX_RECENT_ERROR_LINES = 10;
const DEFAULT_ADAPTER_ID = "codex-cli";
/** How long a merged task keeps its restore points. */
const MERGED_CHECKPOINT_DAYS = 14;
/** What the skill folders may take of the command line: the prompt is an argument too, and Windows allows about 32k in all. */
const MAX_SKILL_DIR_CHARS = 6_000;

export interface McpEndpoint {
  baseUrl: string;
  token: string;
}

function resolveMcpBridgeEntry(): string {
  try {
    return fileURLToPath(import.meta.resolve("@acp/mcp-bridge/cli"));
  } catch {
    // Vite-based test runners do not implement import.meta.resolve.
    return fileURLToPath(new URL("../../node_modules/@acp/mcp-bridge/dist/index.js", import.meta.url));
  }
}

export function buildMcpBridge(
  endpoint: McpEndpoint,
  scope: "worker" | "lead",
  workspaceId: string,
  chatSessionId?: string,
  tools?: string[],
  runId?: string
): AdapterMcpBridgeConfig {
  const query = new URLSearchParams({
    workspaceId,
    ...(chatSessionId ? { chatSessionId } : {}),
    ...(tools ? { tools: tools.join(",") } : {}),
    ...(runId ? { runId } : {})
  });
  return {
    serverName: "acp",
    command: process.env.ACP_NODE_BIN ?? process.execPath,
    args: [resolveMcpBridgeEntry()],
    env: { ACP_MCP_URL: `${endpoint.baseUrl}/mcp/${scope}?${query}`, ACP_MCP_TOKEN: scopeMcpToken(endpoint.token, query) }
  };
}

/** For temp CLI config under dataDir/runs, which may carry the daemon token. */
export function writePrivateJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
}

const START_CONFIG_SUFFIX = ".acp.json";
/** The folders the sweep may delete: <workspace id>/<task id>, as the repository creates them. */
const WORKSPACE_DIR_RE = /^ws_[0-9a-f]{8}$/;
const TASK_DIR_RE = /^task_[0-9a-f]{8}$/;
/** <task id>-check-<random>, as publishes name their checks. */
const CHECK_NAME_RE = /^task_[0-9a-f]{8}-check-[0-9a-f]{8}$/;
/** Marks a task whose work folder is to be removed, so that the next start finishes what failed. */
const REMOVE_SUFFIX = ".remove";
// Starts the mark of a removal the user asked for, which a restart must finish with the same policy.
// The branch head the user confirmed follows it.
const DISCARD_INTENT = "discard";

/**
 * Files of the daemon that no CLI may touch: the database holds every approval, runs/ the MCP tokens of other sessions,
 * the start configs say how to clean up a worktree, and providers.yaml in the config dir names the binaries it executes.
 */
export function daemonPrivatePaths(dataDir: string): string[] {
  const worktrees = path.resolve(dataDir, "worktrees");
  const dirs = fs.existsSync(worktrees) ? fs.readdirSync(worktrees, { withFileTypes: true }).filter((entry) => entry.isDirectory()) : [];
  const startConfigs = dirs.flatMap(({ name }) => fs.readdirSync(path.join(worktrees, name))
    .filter((file) => file.endsWith(START_CONFIG_SUFFIX)).map((file) => path.join(worktrees, name, file)));
  const files = ["acp.sqlite", "acp.sqlite-wal", "acp.sqlite-shm", "runtime.json", "daemon.lock", "daemon.log", "desktop-connection.bin", "runs"]
    .map((name) => path.resolve(dataDir, name));
  const configDir = path.resolve(resolveConfigDir(process.env, resolveDefaultsDir(process.env)));
  return [...files, configDir, ...startConfigs];
}

/** Whether a file or link below dir is newer than the time. Links are not followed. */
async function hasNewerFile(dir: string, mtimeMs: number): Promise<boolean> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() ? await hasNewerFile(file, mtimeMs) : (await fs.promises.lstat(file)).mtimeMs > mtimeMs) return true;
  }
  return false;
}

/** Whether dir is one of the roots or lies inside one, also when either is reached through a link. */
function isWithin(dir: string, roots: string[]): boolean {
  const real = (file: string) => fs.existsSync(file) ? fs.realpathSync.native(file) : path.resolve(file);
  return roots.some((root) => {
    const rel = path.relative(real(root), real(dir));
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  });
}

/** The folders a CLI may read these skills from. The ones that no longer fit are still there through get_skill. */
export function skillDirs(chosen: FrozenSkill[], offered: FrozenSkill[]): string[] {
  let used = 0;
  const skills = [...chosen, ...[...offered].sort(bySkillScope)];
  // 13: the flag, two quotes and a space each.
  return [...new Set(skills.map((skill) => skill.dir))].filter((dir) => (used += dir.length + 13) <= MAX_SKILL_DIR_CHARS);
}

export function mcpConfigPayload({ serverName, command, args, env }: AdapterMcpBridgeConfig) {
  return { mcpServers: { [serverName]: { command, args, env } } };
}

/**
 * agy reads MCP servers from <cwd>/.agents/mcp_config.json. The file holds no secret: the bridge
 * inherits its URL and token from the CLI's environment. Returns a function that puts the file back.
 */
export function writeAgyMcpConfig(cwd: string, { serverName, command, args }: AdapterMcpBridgeConfig): () => void {
  const dir = path.join(cwd, ".agents");
  const file = path.join(dir, "mcp_config.json");
  const hadDir = fs.existsSync(dir);
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const config = original ? (JSON.parse(original) as { mcpServers?: Record<string, unknown> }) : {};
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...config, mcpServers: { ...config.mcpServers, [serverName]: { command, args } } }));
  return () => {
    if (original !== null) fs.writeFileSync(file, original);
    else fs.rmSync(file, { force: true });
    if (!hadDir && fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  };
}

export interface RunOrchestratorDeps {
  repo: DaemonRepository;
  worktreeManager: WorktreeManager;
  dataDir: string;
  providerPool?: ProviderPool;
  getErrorRules?: () => ErrorRules;
  getMaxHandoffs?: () => number;
  resolveAdapter?: (id: string) => AdapterContract;
  onBroadcast?: (msg: WsServerMessage) => void;
  routingConfigLoader?: RoutingConfigLoader;
  verificationGate?: VerificationGate;
  tokenBudget?: number;
  getMcpEndpoint?: () => McpEndpoint | null;
  onTaskSettled?: (task: Task) => void;
  skillsFile?: string;
  /** Ends the task's terminals; a shell holds its folder open on Windows. */
  closeTerminals?: (taskId: string) => Promise<void>;
  /** Saves a restore point when a run ends. */
  checkpoints?: Checkpoints;
  playbooks?: Playbooks;
  /** Without it, no run is offered any skills. */
  skills?: SkillService;
}

export interface StartTaskOptions {
  profile?: TaskProfileId;
  membershipId?: string;
  provider?: string;
  prompt?: string;
  override?: RoutingOverride;
  skipVerification?: boolean;
  chatSessionId?: string;
  /** The new task starts with the files of this restore point. */
  fromCheckpoint?: { id: string; commitSha: string };
  /** The GitHub issue the task comes from. */
  issueNumber?: number;
  /** Start this existing queued task instead of creating one. */
  taskId?: string;
  /** Skills whose full text goes into the prompt. */
  skills?: SkillRef[];
  /** Skills that were chosen before, for another task or for the chat message that starts this one. */
  pinnedSkills?: SkillPin[];
  /** Called once the task row exists, before the worktree is prepared. */
  onCreated?: (task: Task) => void;
}

interface RunContext {
  taskId: string;
  rawPrompt: string;
  profile: TaskProfileId;
  workspace: Workspace;
  worktreePath: string;
  branchName: string;
  adapter: AdapterContract;
  membership: ProviderMembershipConfig | null;
  attemptHandoffs: number;
  triedMemberships: Set<string>;
  steering: string[];
  acpConfig: AcpProjectConfig | null;
  deniedAbsPaths: string[];
  diffCommentId: string | null;
  model: string | null;
  effort: EffortLevel | null;
  tier: ModelTier;
  /** Routing score of the task; null when nothing scored it. */
  score: number | null;
  approvedActions: Set<string>;
  circuitBreaker: CircuitBreaker | null;
  skipVerification: boolean;
  /** The skills the user chose for the task. */
  skills: FrozenSkill[];
  pauseReason?: { kind: "permission" | "doom_loop"; title: string; detail: string; fingerprint: string };
}

interface LaunchRequest {
  promptText: string;
  resumeSessionId?: string | null;
  handoffFromRunId?: string;
  isInitial?: boolean;
  routing?: RoutingDecision;
  contextSummary?: ContextSummary;
  /** The catalog that the prompt holds. Without it the launch makes its own, for the record and the folder access. */
  catalog?: SkillCatalog | null;
  /** Skills that this launch adds to the task. */
  addedSkills?: FrozenSkill[];
}

interface ActiveRun {
  runId: string;
  pid: number;
  stopMode: "none" | "user" | "steer" | "pause_inbox";
  /** The process has ended and been collected, so its PID may belong to someone else now. */
  exited?: boolean;
  closedPromise: Promise<void>;
  pauseKill?: Promise<void>;
  externalSessionId: string | null;
  lastLogOffset: number | null;
  recentLines: string[];
  recentErrorLines: string[];
  context: RunContext;
}

function pushBounded(buffer: string[], line: string, max: number): void {
  buffer.push(line);
  if (buffer.length > max) buffer.shift();
}

const skillsDoNotFit = (advice: string): Error =>
  Object.assign(new Error(`The chosen skills do not fit. ${advice}.`), { code: "BAD_REQUEST" });

function requireCommentFits(comment: CommentText, chosen: string): void {
  if (commentFits(comment, chosen)) return;
  throw Object.assign(new Error("The comment does not fit beside the skills chosen for this task, so no fix was started. " +
    "Shorten the comment, or fix it in a task with fewer skills."), { code: "BAD_REQUEST" });
}

/** get_skill goes by name, so a newly chosen skill replaces the one that has its name, also an older copy of itself. */
const mergeByName = <T extends SkillRef>(known: T[], added: T[]): T[] =>
  [...known.filter((skill) => !added.some((a) => a.name === skill.name)), ...added];

/** What an approved recovery keeps free for the repository context it was approved to get. */
const EXPANDED_CONTEXT_ROOM = 4_000;
/** The task behind a comment is only background for its fix, so it may not take the room of that context. */
const BACKGROUND_ROOM = 2_000;

const lostSkills = (names: string[]): string =>
  `The saved copy of these skills is missing or was changed, so the task goes on without them: ${names.join(", ")}.`;

const noMembership = (message: string): Error => Object.assign(new Error(message), { code: "NO_MEMBERSHIP" });

const stoppedError = (taskId: string): Error =>
  Object.assign(new Error(`Task ${taskId} was stopped while starting`), { code: "STOPPED" });

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

// A missing cwd or log directory also raises ENOENT; only a spawn failure inside an existing worktree means a missing CLI.
function isMissingBinary(err: unknown, worktreePath: string): boolean {
  const { code, syscall } = err as NodeJS.ErrnoException;
  return code === "ENOENT" && Boolean(syscall?.startsWith("spawn")) && fs.existsSync(worktreePath);
}

// Command approval is bound to the last synced .acp.yaml command snapshot so git pull changes need re-sync.
function commandsApproved(workspace: Workspace, liveConfig: AcpProjectConfig | null): boolean {
  if (workspace.allowBootstrapCommands !== true || !liveConfig || !workspace.acpConfig) return false;
  return (
    JSON.stringify(liveConfig.bootstrap.prepareCommands) === JSON.stringify(workspace.acpConfig.bootstrap.prepareCommands) &&
    JSON.stringify(liveConfig.bootstrap.cleanupCommands) === JSON.stringify(workspace.acpConfig.bootstrap.cleanupCommands)
  );
}

export function verificationCommandsApproved(workspace: Workspace, liveConfig: AcpProjectConfig | null): boolean {
  return commandsApproved(workspace, liveConfig) &&
    JSON.stringify(liveConfig?.verify) === JSON.stringify(workspace.acpConfig?.verify);
}

const MAX_TEST_COMMAND_CHARS = 200;

// Anything else (spaces, quotes, *, shell operators) would change what a permission rule or the shell reads.
const PLAIN_WORD = /^[\w@%+=:,./-]+$/;

// Read from the branch tasks start from: not what happens to be checked out, and not what an agent has edited.
function hasNpmTestScript({ rootPath, mainBranch }: Workspace): boolean {
  try {
    // Not the bare name: Windows would take a git.exe lying in the repository.
    const git = resolveExecutable("git", ["show", `${mainBranch}:package.json`, "--"], { cwd: rootPath });
    const manifest = execFileSync(git.command, git.args,
      { cwd: rootPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5_000 });
    return Boolean(JSON.parse(manifest).scripts?.test);
  } catch {
    return false;
  }
}

/**
 * The test commands the agent may run without asking, as it has to type them: those of .acp.yaml that the user approved.
 * A project without that file gets `npm test` if it has such a script, with no approval: the user chose this,
 * knowing that the script runs code the agent may have written.
 */
function approvedTestCommands(workspace: Workspace): string[] {
  let config: AcpProjectConfig | null;
  try {
    // The file as it is now, not as the task started with it: a command the user took out must not be allowed again.
    config = loadAcpConfig(workspace.rootPath);
  } catch {
    return [];
  }
  if (!config) return hasNpmTestScript(workspace) ? ["npm test"] : [];
  if (!verificationCommandsApproved(workspace, config)) return [];
  return config.verify.test
    .map(({ command, args }) => [command, ...args])
    .filter((words) => words.every((word) => PLAIN_WORD.test(word)))
    .map((words) => words.join(" "))
    // The hint has to fit on the command line next to the prompt.
    .filter((line) => line.length <= MAX_TEST_COMMAND_CHARS);
}

// agy often reads files with a shell command. Headless, that is denied and the run ends with nothing changed.
const AGY_HINT = "# Files\nRead, search and list files with your file tools, not with shell commands: a shell command that was not allowed to you is denied and ends the run.";

const testHint = (commands: string[]): string =>
  `# Tests\nYou may run these without asking. Type each one exactly, alone, with no pipe, redirect or cd:\n${commands.map((c) => `- ${c}`).join("\n")}`;

const conflict = (message: string): Error => Object.assign(new Error(message), { code: "CONFLICT" });

function inboxConflict(): Error {
  return Object.assign(new Error("Inbox item is already resolved"), { code: "CONFLICT" });
}

// Recognize tool completions carried by the adapters as generic output. The
// original payload remains intact for permission and error fingerprint checks.
function normalizeToolEvent(event: ParsedAdapterEvent): ParsedAdapterEvent {
  if (event.type !== "run.output") return event;
  const item = event.data.item as { type?: unknown; command?: unknown } | undefined;
  if (item?.type === "command_execution") {
    return { ...event, type: "run.tool", summary: String(item.command ?? event.summary), highSignal: true };
  }
  const message = event.data.message as { content?: Array<{ type?: unknown }> } | undefined;
  if (Array.isArray(message?.content) && message.content.some((block) => block?.type === "tool_result")) {
    return { ...event, type: "run.tool", highSignal: true };
  }
  return event;
}

export class RunOrchestrator {
  private readonly activeByTask = new Map<string, ActiveRun>();
  /** Cleanup of each task's last run. Its worktree is removed only after it. */
  private readonly leftovers = new Map<string, Promise<void>>();
  private readonly transitioning = new Set<string>();
  private readonly transitions = new Map<string, Promise<unknown>>();
  /** Work of the daemon's own that transitions wait for. It refuses nobody and does not count as activity. */
  private readonly background = new Map<string, Promise<unknown>>();
  private readonly stopRequested = new Set<string>();
  /** Ends the prepare commands of a start in progress. */
  private readonly startAborts = new Map<string, AbortController>();
  private readonly pausedByTask = new Map<string, ActiveRun>();
  private portAllocation: Promise<unknown> = Promise.resolve();
  /** Blocks of the checks of running publishes, which no task records. */
  private readonly checkPorts = new Set<number>();
  private stoppingAll = false;
  /** Set by the first stopAll and never cleared: the daemon is going away. */
  private stopped = false;
  private readonly bootstrapManager = new WorktreeBootstrapManager();
  private readonly resolveAdapter: (id: string) => AdapterContract;
  private broadcast: (msg: WsServerMessage) => void;

  constructor(private readonly deps: RunOrchestratorDeps) {
    this.resolveAdapter = deps.resolveAdapter ?? getAdapter;
    this.broadcast = deps.onBroadcast ?? (() => {});
  }

  setBroadcaster(fn: (msg: WsServerMessage) => void): void {
    this.broadcast = fn;
  }

  get isActive(): boolean {
    return this.activeByTask.size > 0 || this.transitioning.size > 0;
  }

  private get tokenBudget(): number {
    return this.deps.tokenBudget ?? this.deps.routingConfigLoader?.getConfig().contextTokenBudget ?? 6000;
  }

  private newCircuitBreaker(): CircuitBreaker {
    return new CircuitBreaker(this.deps.routingConfigLoader?.getConfig().circuitBreaker ?? {
      maxRepeatedErrors: 3, maxConsecutiveToolErrors: 4, maxDiffLines: 1500
    });
  }

  private skillRegistry(): SkillRegistry | null {
    return this.deps.skillsFile ? loadSkillRegistry(this.deps.skillsFile) : null;
  }

  private skillsText(profile: TaskProfileId, prompt: string): string {
    const registry = this.skillRegistry();
    return registry ? scrubSecretsAndPii(selectSkills(registry, profile, prompt).map((s) => s.instructions).join("\n\n")).text : "";
  }

  /** The chosen skills, frozen. Throws BAD_REQUEST when one cannot be used or they do not fit beside the task. */
  private async chooseSkills(workspace: Workspace, prompt: string, options: StartTaskOptions): Promise<{ skills: FrozenSkill[]; lost: string[] }> {
    if (!this.deps.skills) return { skills: [], lost: [] };
    // A task that waited holds what was chosen then, not what its skills look like now.
    const pins = options.taskId ? this.deps.repo.skills.listTaskSkills(options.taskId) : options.pinnedSkills ?? [];
    const refs = options.taskId ? [] : options.skills ?? [];
    const { skills: pinned, lost } = await this.deps.skills.pinned(pins, workspace);
    const skills = mergeByName(pinned, await this.deps.skills.resolve(refs, workspace));
    if (skills.length && skillBudget({ profile: options.profile ?? "quick_fix", task: prompt, skills }).over) {
      // A rewind keeps the task's skills, so only the message can change.
      throw skillsDoNotFit(options.fromCheckpoint ? "Shorten the new message" : "Remove one or shorten the task");
    }
    return { skills, lost };
  }

  /** The context of a run that continues the task, with the task's skills from their checked copies. Never throws. */
  private async withTaskSkills(context: RunContext): Promise<RunContext> {
    return { ...context, skills: await this.taskSkills(context) ?? context.skills };
  }

  private async taskSkills({ taskId, workspace }: Pick<RunContext, "taskId" | "workspace">): Promise<FrozenSkill[] | null> {
    if (!this.deps.skills) return null;
    const { skills, lost } = await this.deps.skills.pinned(this.deps.repo.skills.listTaskSkills(taskId), workspace);
    if (lost.length) this.warnOnce(taskId, lostSkills(lost));
    return skills;
  }

  /** What a resumed session was offered: its prompt still names those copies. For the record and the folder access. */
  private async resumedCatalog({ workspace, skills: chosen }: RunContext, runId: string | undefined): Promise<SkillCatalog | null> {
    if (!this.deps.skills || !runId) return null;
    const offered = this.deps.repo.skills.listRunSkills(runId)
      .filter((skill) => !skill.selected && !chosen.some((c) => c.name === skill.name));
    const { skills } = await this.deps.skills.pinned(offered, workspace);
    return { skills, snapshotRoot: "", block: "", warning: null };
  }

  /** What this run is offered beside its chosen skills. Never throws: a task also runs without a catalog. */
  private async catalogFor({ workspace, membership, adapter, skills }: Pick<RunContext, "workspace" | "membership" | "adapter" | "skills">): Promise<SkillCatalog | null> {
    if (!this.deps.skills) return null;
    try {
      return await this.deps.skills.catalogFor(workspace, membership ?? { adapter: adapter.id }, skills);
    } catch (err: unknown) {
      console.error("[acp-daemon] the skills could not be listed:", err);
      return { skills: [], snapshotRoot: "", block: "", warning: "The skills could not be listed, so none are offered." };
    }
  }

  /** Everything about the routing that does not depend on the account; `route` then adds the account's model. */
  private async scoreTask(workspace: Workspace, prompt: string, profile: TaskProfileId, override?: RoutingOverride) {
    const config = this.deps.routingConfigLoader?.getConfig();
    if (!config) return null;
    const acpConfig = loadAcpConfig(workspace.rootPath);
    const compiled = await compileContext({ repoPath: workspace.rootPath, prompt, tokenBudget: this.tokenBudget, denyPaths: acpConfig?.env.denyPaths });
    const signals = computeRoutingSignals({
      prompt, profile, hasOracle: Boolean(acpConfig?.verify.build.length || acpConfig?.verify.test.length),
      matchedFileCount: compiled.files.length, estimatedTokens: compiled.summary.totalTokensEstimate
    });
    const route = (adapterId: string) => routeTask2D({ config, adapterId, signals, override });
    // The adapter only decides the model, so the tier is known before an account is.
    return { ...compiled, route, tier: route(DEFAULT_ADAPTER_ID).tier };
  }

  private accountOptions(tier: ModelTier | undefined) {
    const tierModels = this.deps.routingConfigLoader?.getConfig().tierModels;
    return {
      weight: tier === "frontier" ? "heavy" as const : "routine" as const,
      hasTopModel: (adapterId: string) => Boolean(tierModels?.[adapterId]?.frontier)
    };
  }

  /** The plan shows what will really run, not what was asked for. */
  private asItRuns(routing: RoutingDecision, adapterId: string): RoutingDecision {
    const effort = this.resolveAdapter(adapterId).effectiveEffort?.(routing.model, routing.effort) ?? routing.effort;
    if (effort === routing.effort) return routing;
    const reason = `${routing.effort} effort is not available on ${routing.model}, so it runs as ${effort}.`;
    return { ...routing, effort, rationale: [...routing.rationale, reason] };
  }

  /** `queues`: the caller starts with startOrQueue, so a busy account does not block the start. */
  async previewDryRun(workspace: Workspace, input: StartTaskOptions = {}, queues = false): Promise<DryRunPreview> {
    const pool = this.deps.providerPool;
    const scored = await this.scoreTask(workspace, input.prompt ?? "", input.profile ?? "quick_fix", input.override);
    const selected = pool?.select({ preferredId: input.membershipId, adapterFilter: input.provider, ...this.accountOptions(scored?.tier) });
    const free = selected?.membership ?? null;
    // As startOrQueue: a task whose account is only busy can still be started, and waits.
    const busy = queues && pool && (!free || (input.membershipId && free.id !== input.membershipId))
      ? pool.selectMembership({ preferredId: input.membershipId, adapterFilter: input.provider, ignoreConcurrency: true })
      : null;
    const waits = busy !== null && (!input.membershipId || busy.id === input.membershipId);
    const membership = waits ? busy : free;
    const adapterId = membership?.adapter ?? (pool ? null : (input.provider ?? DEFAULT_ADAPTER_ID));
    const capabilities = adapterId ? this.resolveAdapter(adapterId).capabilities : null;
    const dirtyRepo = await this.deps.worktreeManager.isDirty(workspace.rootPath);

    const warnings: string[] = [];
    if (dirtyRepo) warnings.push("Repository has uncommitted changes; commit or stash before starting.");
    if (pool && !membership) warnings.push("No healthy provider membership is available.");
    if (input.membershipId && membership && membership.id !== input.membershipId) {
      warnings.push(`Requested membership ${input.membershipId} is unavailable; ${membership.id} will be used.`);
    }
    if (waits) warnings.push("The account is busy, so the task will wait and start by itself.");
    else if (selected?.reason) warnings.push(selected.reason);
    if (capabilities && !capabilities.supportsMidFlightSteering) {
      warnings.push(
        capabilities.supportsSessionResume
          ? "Steering stops the run and resumes the session."
          : "Steering stops the run and starts a Clean Handoff."
      );
    }
    try {
      this.skillRegistry();
    } catch (err: unknown) {
      warnings.push(`The task will not start. ${toError(err).message}`);
    }
    if (this.deps.skills) {
      const { skills } = await this.chooseSkills(workspace, input.prompt ?? "", input).catch((err: unknown) => {
        warnings.push(`The task will not start. ${toError(err).message}`);
        return { skills: [] };
      });
      const adapter = this.resolveAdapter(adapterId ?? DEFAULT_ADAPTER_ID);
      const catalog = await this.catalogFor({ workspace, membership, adapter, skills });
      if (catalog?.warning) warnings.push(catalog.warning);
    }
    if (adapterId === "codex-cli" && fs.existsSync(path.join(workspace.rootPath, ".env"))) {
      warnings.push(
        "codex-cli does not support CLI --settings file deny rules; worktree isolation still avoids copying .env."
      );
    }

    return {
      workspaceId: workspace.id,
      profile: input.profile ?? "quick_fix",
      selectedMembershipId: membership?.id ?? null,
      waits,
      adapter: adapterId,
      fallbackOrder: pool?.getFallbackOrder(membership?.id ?? null) ?? [],
      branchName: "acp/<task-id>",
      dirtyRepo,
      capabilities,
      warnings,
      routing: scored ? this.asItRuns(scored.route(adapterId ?? DEFAULT_ADAPTER_ID), adapterId ?? DEFAULT_ADAPTER_ID) : null,
      contextSummary: scored?.summary ?? null
    };
  }

  /** Options of the tasks that wait for a busy account. In memory: a restart fails them, like any task without a run. */
  private readonly waiting = new Map<string, StartTaskOptions>();

  /** As startTask, but when every usable account is only busy, the task waits for one instead of being refused. */
  async startOrQueue(workspace: Workspace, prompt: string, options: StartTaskOptions): Promise<{ task: Task; run: TaskRun | null }> {
    // Before the first attempt, which also refuses a bad choice now rather than when its turn comes. An await between
    // the refusal below and `waiting.set` could miss the moment an account gets free.
    const { skills, lost } = await this.chooseSkills(workspace, prompt, options);
    const pinnedSkills = [...(options.pinnedSkills ?? []).filter((pin) => lost.includes(pin.name)), ...skills];
    try {
      return await this.startTask(workspace, prompt, { ...options, skills: [], pinnedSkills });
    } catch (err: unknown) {
      const usable = this.deps.providerPool?.selectMembership({ preferredId: options.membershipId, adapterFilter: options.provider, ignoreConcurrency: true });
      if ((err as { code?: string }).code !== "NO_MEMBERSHIP" || !usable || (options.membershipId && usable.id !== options.membershipId)) throw err;
      const task = this.deps.repo.runInTransaction(() => {
        const created = this.deps.repo.createTask({ workspaceId: workspace.id, prompt, profile: options.profile ?? "quick_fix", issueNumber: options.issueNumber });
        this.deps.repo.skills.saveTaskSkills(created.id, skills);
        return created;
      });
      this.waiting.set(task.id, options);
      this.broadcast({ kind: "task.updated", task });
      this.emitEvent(task.id, null, "task.warning", { summary: "Every account that can run this task is busy. It starts by itself when one is free." });
      return { task, run: null };
    }
  }

  /** The waiting tasks of one project, oldest first, with what they were started with. */
  waitingTasks(workspaceId: string): Array<{ id: string; options: StartTaskOptions }> {
    for (const id of this.waiting.keys()) {
      if (this.deps.repo.getTask(id)?.status !== "queued") this.waiting.delete(id);
    }
    return [...this.waiting].filter(([id]) => this.deps.repo.getTask(id)!.workspaceId === workspaceId)
      .map(([id, options]) => ({ id, options }));
  }

  async startTask(
    workspace: Workspace,
    prompt: string,
    opts?: string | StartTaskOptions
  ): Promise<{ task: Task; run: TaskRun }> {
    const options: StartTaskOptions = typeof opts === "string" ? { provider: opts } : (opts ?? {});
    const { taskId } = options;
    if (!taskId) {
      // Registered as a transition once the row exists, so stopTask and stopAll also reach a start that is still bootstrapping.
      const start: Promise<{ task: Task; run: TaskRun }> = this.startRun(workspace, prompt, { ...options, onCreated: (task) => {
        this.withTransition(task.id, () => start).catch(() => {});
        this.broadcast({ kind: "task.updated", task });
        options.onCreated?.(task);
      } });
      return start;
    }
    // Checked and registered without an await in between, so a queued row is only ever started once.
    if (this.transitioning.has(taskId) || this.activeByTask.has(taskId) || this.deps.repo.getTask(taskId)?.status !== "queued") {
      throw new Error(`Task ${taskId} is busy`);
    }
    // Registered as a transition so stopTask and stopAll also reach a task that is still bootstrapping.
    return this.withTransition(taskId, () => this.startRun(workspace, prompt, options).catch((err: unknown) => {
      const { code } = err as { code?: string };
      // A stop by the user always fails the row. Otherwise these codes leave it queued for a later attempt.
      const stopped = this.stopRequested.has(taskId) && !this.stoppingAll;
      const retryable = code === "NO_MEMBERSHIP" || code === "REPO_DIRTY" || code === "STOPPED" || code === "UNLANDED";
      if (code === "UNLANDED") this.warnOnce(taskId, `The task waits because of an earlier start. ${toError(err).message} It then starts by itself.`);
      if ((stopped || !retryable) && this.deps.repo.getTask(taskId)?.status !== "failed") {
        if (!stopped) this.emitEvent(taskId, null, "run.error", { message: toError(err).message, code: "START_ERROR" });
        this.setTaskStatus(taskId, "failed");
      }
      throw err;
    }));
  }

  private async startRun(
    workspace: Workspace,
    prompt: string,
    options: StartTaskOptions
  ): Promise<{ task: Task; run: TaskRun }> {
    const profile = options.profile ?? "quick_fix";
    const pool = this.deps.providerPool;

    const select = (tier?: ModelTier) => {
      if (!pool) return { membership: null, reason: undefined };
      const selected = pool.select({ preferredId: options.membershipId, adapterFilter: options.provider, ...this.accountOptions(tier) });
      if (!selected.membership) throw noMembership("No eligible provider membership is available");
      if (options.membershipId && selected.membership.id !== options.membershipId) {
        throw noMembership(`Requested membership ${options.membershipId} is unavailable`);
      }
      return selected;
    };
    // Refused before the repository is read: a waiting task is tried again and again.
    select();
    // Before the worktree exists, so an invalid skills file fails with nothing to roll back.
    const skills = this.skillsText(profile, prompt);
    const { skills: chosen, lost } = await this.chooseSkills(workspace, prompt, options);
    const scored = await this.scoreTask(workspace, prompt, profile, options.override);
    // No await from here until the slot is taken, so concurrent starts cannot exceed the limit.
    const { membership, reason: accountReason } = select(scored?.tier);
    const adapter = this.resolveAdapter(membership?.adapter ?? options.provider ?? DEFAULT_ADAPTER_ID);
    // Before the slot is taken: nothing may throw between that and the try that releases it.
    const routing = scored?.route(adapter.id);
    if (membership) pool!.acquireSlot(membership.id);

    let context: RunContext;
    try {
      context = await this.prepareWorktree(workspace, prompt, profile, adapter, membership, options, chosen);
      context = { ...context, model: routing?.model ?? null, effort: routing?.effort ?? null,
        tier: routing?.tier ?? "balanced", score: routing?.score ?? null, skipVerification: options.skipVerification ?? false };
      // Stopped while bootstrapping: nothing may be spawned for it.
      if (this.stopRequested.has(context.taskId)) {
        // startTask decides about a queued row; nothing would ever start another one again.
        if (!options.taskId) this.setTaskStatus(context.taskId, "failed");
        await this.rollbackWorktree(context.taskId, context);
        throw stoppedError(context.taskId);
      }
    } catch (err: unknown) {
      if (membership) pool!.releaseSlot(membership.id);
      throw err;
    }

    if (lost.length) this.warnOnce(context.taskId, lostSkills(lost));

    for (;;) {
      // Again for another account: its CLI may load other skills by itself.
      const catalog = await this.catalogFor(context);
      try {
        const run = await this.launchRun(context, {
          // A prompt that is too long is cut at the end, so what matters most comes first.
          promptText: [
            TASK_PROFILES[profile].promptPrefix + prompt,
            selectedBlock(chosen),
            catalog?.block,
            skills && `# Skills\n${skills}`,
            scored?.compiledText && `# Repository Context\n${scored.compiledText}`
          ].filter(Boolean).join("\n\n"),
          catalog,
          addedSkills: chosen,
          isInitial: true,
          // A fallback for a missing CLI is another account than the reason names.
          routing: routing ? { ...routing, model: context.model,
            ...(context.membership?.id === membership?.id && accountReason ? { accountReason } : {}) } : undefined,
          contextSummary: scored?.summary
        });
        return { task: this.deps.repo.getTask(context.taskId)!, run };
      } catch (err: unknown) {
        const next = this.nextAfterMissingBinary(context, err, options.provider);
        if (!next) {
          // As above: startTask decides about a queued row that was stopped before its run existed.
          if (!options.taskId || (err as { code?: string }).code !== "STOPPED") this.setTaskStatus(context.taskId, "failed");
          await this.rollbackWorktree(context.taskId, context);
          throw err;
        }
        context = next;
      }
    }
  }

  /**
   * Deletes the restore points of tasks that were merged long enough ago, so that their git refs do not keep
   * objects in the repository for good. Never throws.
   */
  async expireCheckpoints(now = Date.now()): Promise<void> {
    const { checkpoints, repo } = this.deps;
    if (!checkpoints) return;
    const before = now - MERGED_CHECKPOINT_DAYS * 24 * 60 * 60 * 1000;
    for (const task of repo.listTasks()) {
      if (this.stopped) return;
      if (task.status !== "done" || checkpoints.list(task.id).length === 0) continue;
      const merged = repo.listEventsByTask(task.id).findLast((event) => event.type === "merge.completed");
      if (!merged || Date.parse(merged.createdAt) > before) continue;
      try {
        await checkpoints.deleteAll(repo.getWorkspace(task.workspaceId)!, task.id);
      } catch (err: unknown) {
        console.error(`[acp-daemon] old restore points of ${task.id} could not be deleted:`, err);
      }
    }
  }

  /** Starts a new task with the files of a restore point. The task it was saved for stays as it is. */
  async rewind(checkpointId: string, input: RewindInput): Promise<{ task: Task; run: TaskRun }> {
    const checkpoint = this.deps.checkpoints?.get(checkpointId);
    if (!checkpoint) throw Object.assign(new Error("Restore point not found"), { code: "NOT_FOUND" });
    const source = this.deps.repo.getTask(checkpoint.taskId)!;
    if (["queued", "running", "verifying"].includes(source.status)) throw conflict("The task is still working. Stop it first.");
    const workspace = this.deps.repo.getWorkspace(source.workspaceId)!;
    if (!(await verifyCommitExists(workspace.rootPath, checkpoint.commitSha))) {
      throw conflict("This restore point is no longer available.");
    }
    // Checked here, so that no failed task is left behind for it.
    if (await this.deps.worktreeManager.isDirty(workspace.rootPath)) {
      throw conflict("The repository has uncommitted changes. Commit or stash them first.");
    }
    return this.startTask(workspace, input.prompt, {
      profile: input.profile ?? source.profile,
      membershipId: input.membershipId,
      chatSessionId: source.chatSessionId ?? undefined,
      fromCheckpoint: { id: checkpoint.id, commitSha: checkpoint.commitSha },
      pinnedSkills: this.deps.repo.skills.listTaskSkills(source.id)
    });
  }

  /** Throws BAD_REQUEST when the comment has no room beside the task's skills. */
  async checkCommentFits(task: Task, comment: CommentText): Promise<void> {
    const workspace = this.deps.repo.getWorkspace(task.workspaceId);
    if (workspace) requireCommentFits(comment, selectedBlock(await this.taskSkills({ taskId: task.id, workspace }) ?? []));
  }

  async runDiffCommentFix(taskId: string, commentId: string): Promise<{ run: TaskRun; comment: DiffComment }> {
    if (this.transitioning.has(taskId) || this.activeByTask.has(taskId)) {
      throw new Error(`Task ${taskId} is busy`);
    }
    const task = this.deps.repo.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    // startTask is still bootstrapping while the task is queued or running without an active process.
    if (["queued", "running", "verifying", "needs_approval"].includes(task.status)) throw new Error(`Task ${taskId} is busy`);
    const comment = this.deps.repo.getDiffComment(commentId);
    if (!comment || comment.taskId !== taskId) throw new Error(`Comment ${commentId} not found`);
    const { worktreePath, branchName } = task;
    // Checked before provider selection: spawning in a missing cwd raises ENOENT and would blame the provider.
    if (!worktreePath || !fs.existsSync(worktreePath)) throw new Error("Task worktree directory does not exist");
    const workspace = this.deps.repo.getWorkspace(task.workspaceId);
    if (!workspace) throw new Error(`Workspace ${task.workspaceId} not found`);

    return this.withTransition(taskId, async () => {
      const skills = await this.taskSkills({ taskId, workspace }) ?? [];
      const chosen = selectedBlock(skills);
      // Also for a resumed session, as a failover would need both. Before anything changes, so the task stays as it is.
      requireCommentFits(comment, chosen);
      const acpConfig = loadAcpConfig(workspace.rootPath);
      const deniedAbsPaths = this.bootstrapManager.collectDeniedAbsPaths(workspace.rootPath, worktreePath, acpConfig);
      const lastRun = this.deps.repo.listTaskRuns(taskId).at(-1);
      const pool = this.deps.providerPool;
      const routed = lastRun ? this.deps.repo.insights.runRouting(lastRun.id) : null;
      const membership = pool?.selectMembership({ preferredId: lastRun?.membershipId ?? undefined, ...this.accountOptions(routed?.tier) }) ?? null;
      if (pool && !membership) throw new Error("No eligible provider membership is available");
      const adapter = this.resolveAdapter(membership?.adapter ?? lastRun?.provider ?? DEFAULT_ADAPTER_ID);
      const resumeSessionId =
        adapter.capabilities.supportsSessionResume &&
        lastRun?.provider === adapter.id &&
        lastRun.membershipId === (membership?.id ?? null)
          ? lastRun.externalSessionId
          : null;
      const rawPrompt = buildDiffCommentPrompt(comment, task.prompt);
      const context: RunContext = {
        taskId,
        // Carries the comment into failover and steering handoff prompts.
        rawPrompt,
        // A fix run edits files, so a read-only profile constraint must not follow it.
        profile: "quick_fix",
        workspace,
        worktreePath,
        branchName: branchName ?? "",
        adapter,
        membership,
        attemptHandoffs: 0,
        triedMemberships: new Set(membership ? [membership.id] : []),
        steering: [],
        acpConfig,
        deniedAbsPaths,
        diffCommentId: comment.id,
        // A model name means nothing to another CLI.
        model: lastRun?.provider === adapter.id
          ? lastRun.model
          : this.deps.routingConfigLoader?.getConfig().tierModels[adapter.id]?.[routed?.tier ?? "balanced"] ?? null,
        effort: lastRun?.effort ?? null,
        tier: routed?.tier ?? "balanced",
        score: routed?.score ?? null,
        // Text from outside may ask for what the user once approved, so nothing carries over to its fix.
        approvedActions: comment.externalId ? new Set<string>() : this.approvedActions(taskId),
        circuitBreaker: null,
        skipVerification: false,
        skills
      };

      if (membership) pool!.acquireSlot(membership.id);
      let slotOwnedHere = membership !== null;
      try {
        const catalog = resumeSessionId ? await this.resumedCatalog(context, lastRun?.id) : await this.catalogFor(context);
        // Not in rawPrompt: a handoff adds the skills by itself.
        const promptText = resumeSessionId
          ? rawPrompt
          : buildDiffCommentPrompt(comment, task.prompt, { chosen, catalog: catalog?.block });
        slotOwnedHere = false;
        const run = await this.launchRun(context, { promptText, resumeSessionId, catalog });
        // A short fix could end before the queue reaches the task, and be merged without anyone having queued it.
        const changed = this.deps.repo.getTask(taskId)!;
        if (changed.mergeQueuedAt) {
          this.deps.repo.setMergeQueuedAt(taskId, null);
          this.setTaskStatus(taskId, changed.status);
          this.emitEvent(taskId, null, "merge.failed", { summary: "Removed from the merge queue" });
        }
        this.emitEvent(taskId, run.id, "diff.commented", {
          summary: `${comment.filePath}:${comment.startLine}-${comment.endLine}`,
          commentId: comment.id
        });
        if (this.stopRequested.has(taskId)) await this.killActive(taskId);
        return { run, comment: this.deps.repo.getDiffComment(comment.id)! };
      } catch (err: unknown) {
        if (slotOwnedHere) pool!.releaseSlot(membership!.id);
        this.setTaskStatus(taskId, "failed");
        throw err;
      }
    });
  }

  private steerable(taskId: string): ActiveRun {
    if (this.transitioning.has(taskId)) throw new Error(`Task ${taskId} is already in transition`);
    const active = this.activeByTask.get(taskId);
    if (!active || active.stopMode !== "none") throw new Error(`Task ${taskId} has no active run to steer`);
    return active;
  }

  /** `skills` are added to the task. A later handoff needs all of its skills, so all of them must fit. */
  async steerTask(taskId: string, instruction: string, skills: SkillRef[] = []): Promise<{ runId: string }> {
    let active = this.steerable(taskId);
    let addedSkills: FrozenSkill[] = [];
    const withAdded = <T extends SkillRef>(known: T[]) => mergeByName<T | FrozenSkill>(known, addedSkills);
    if (skills.length && this.deps.skills) {
      // Before the run is stopped, so that a refusal changes nothing.
      const { workspace, profile, rawPrompt, steering, skills: known } = active.context;
      addedSkills = await this.deps.skills.resolve(skills, workspace);
      if (skillBudget({ profile, task: [rawPrompt, ...steering, instruction].join("\n"), skills: withAdded(known) }).over) throw skillsDoNotFit("Remove one or shorten the note");
      active = this.steerable(taskId);
    }

    return this.withTransition(taskId, async () => {
      active.stopMode = "steer";
      try {
        await this.killRun(active);
      } catch (err: unknown) {
        active.stopMode = "none";
        throw err;
      }
      await active.closedPromise;
      if (this.stopRequested.has(taskId)) {
        this.setTaskStatus(taskId, "failed");
        throw new Error(`Task ${taskId} was stopped during steering`);
      }

      let context: RunContext = { ...active.context, steering: [...active.context.steering, instruction] };
      // Reserve before the next await so another task cannot take the slot while the diff is collected.
      let slotOwnedHere = false;
      try {
        if (context.membership) {
          this.deps.providerPool!.acquireSlot(context.membership.id);
          slotOwnedHere = true;
        }
        this.emitEvent(taskId, active.runId, "run.steered", { summary: instruction });
        const resumeSessionId = context.adapter.capabilities.supportsSessionResume ? active.externalSessionId : null;
        if (addedSkills.length) this.deps.repo.skills.saveTaskSkills(taskId, withAdded<SkillPin>(this.deps.repo.skills.listTaskSkills(taskId)));
        context = await this.withTaskSkills(context);
        const prompt = resumeSessionId
          ? { promptText: [instruction, selectedBlock(addedSkills)].filter(Boolean).join("\n\n"), catalog: await this.resumedCatalog(context, active.runId) }
          : await this.handoffPrompt(context, active.recentLines, "User steering");

        slotOwnedHere = false;
        const run = await this.launchRun(context, { ...prompt, resumeSessionId, addedSkills });
        if (this.stopRequested.has(taskId)) await this.killActive(taskId);
        return { runId: run.id };
      } catch (err: unknown) {
        // No continuation exists, so this is a real terminal failure rather than a transition.
        if (slotOwnedHere) this.deps.providerPool!.releaseSlot(context.membership!.id);
        this.setTaskStatus(taskId, "failed");
        throw err;
      }
    });
  }

  async stopTask(taskId: string): Promise<boolean> {
    const dequeued = this.dequeueMerge(taskId);
    if (this.transitioning.has(taskId)) {
      this.stopRequested.add(taskId);
      this.startAborts.get(taskId)?.abort();
      await this.transitions.get(taskId)?.catch(() => {});
      return this.activeByTask.has(taskId) ? this.killActive(taskId) : true;
    }
    const task = this.deps.repo.getTask(taskId);
    // A task waiting for its turn has no process; failing it keeps the scheduler away.
    if (task?.status === "queued" && (task.specArtifactId || this.waiting.has(taskId)) && !this.activeByTask.has(taskId)) {
      this.setTaskStatus(taskId, "failed");
      return true;
    }
    return (await this.killActive(taskId)) || dequeued;
  }

  /** For a task that waits in the merge queue. The queue skips it once the flag is gone; one being tested is "verifying". */
  private dequeueMerge(taskId: string): boolean {
    const task = this.deps.repo.getTask(taskId);
    if (!task?.mergeQueuedAt || task.status !== "ready_to_merge") return false;
    this.deps.repo.setMergeQueuedAt(taskId, null);
    this.setTaskStatus(taskId, "ready_to_merge");
    this.emitEvent(taskId, null, "merge.failed", { summary: "Removed from the merge queue" });
    return true;
  }

  async stopAll(): Promise<void> {
    const ids = new Set([...this.activeByTask.keys(), ...this.transitioning]);
    this.stopped = true;
    this.stoppingAll = true;
    try {
      await Promise.all(Array.from(ids, (id) => this.stopTask(id)));
    } finally {
      this.stoppingAll = false;
    }
  }

  private async killActive(taskId: string): Promise<boolean> {
    const active = this.activeByTask.get(taskId);
    if (!active) return false;
    if (active.stopMode !== "pause_inbox") active.stopMode = "user";
    await this.killRun(active);
    await active.closedPromise;
    return true;
  }

  private async killRun(run: ActiveRun): Promise<void> {
    if (!run.exited) await killProcessTree(run.pid, 600);
  }

  private withTransition<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    this.transitioning.add(taskId);
    const pending = this.background.get(taskId);
    const transition = (pending ? pending.then(fn) : fn()).finally(() => {
      this.transitioning.delete(taskId);
      this.transitions.delete(taskId);
      this.stopRequested.delete(taskId);
    });
    this.transitions.set(taskId, transition);
    return transition;
  }

  /** Whether something is being done with the task right now. */
  isBusy(taskId: string): boolean {
    return this.transitions.has(taskId) || this.activeByTask.has(taskId);
  }

  /** Runs fn unless the task is busy. Whatever is done with the task meanwhile starts after it. */
  async runInBackground(taskId: string, fn: () => Promise<void>): Promise<void> {
    if (this.isBusy(taskId) || this.background.has(taskId)) return;
    const work = fn();
    this.background.set(taskId, work.catch(() => {}).finally(() => this.background.delete(taskId)));
    await work;
  }

  /** Waits for the task's current transition, then runs fn as one: other actions on the task are refused or wait. */
  async runExclusive<T>(taskId: string, fn: (stopRequested: () => boolean) => Promise<T>): Promise<T> {
    while (this.transitions.has(taskId)) await this.transitions.get(taskId)!.catch(() => {});
    return this.withTransition(taskId, () => fn(() => this.stopRequested.has(taskId)));
  }

  private async prepareWorktree(
    workspace: Workspace,
    prompt: string,
    profile: TaskProfileId,
    adapter: AdapterContract,
    membership: ProviderMembershipConfig | null,
    { chatSessionId, onCreated, taskId, fromCheckpoint, issueNumber }: StartTaskOptions = {},
    skills: FrozenSkill[] = []
  ): Promise<RunContext> {
    const task = taskId
      ? this.deps.repo.getTask(taskId)!
      : this.deps.repo.createTask({ workspaceId: workspace.id, prompt, profile, chatSessionId,
        parentCheckpointId: fromCheckpoint?.id, issueNumber });
    // A crash during an earlier start leaves a worktree and branch that would block this one.
    if (task.worktreePath) {
      const failure = await this.rollbackWorktree(task.id, { workspace, worktreePath: task.worktreePath,
        branchName: task.branchName ?? "", acpConfig: loadAcpConfig(workspace.rootPath) });
      if (failure) throw failure;
    }
    onCreated?.(task);
    const abort = new AbortController();
    this.startAborts.set(task.id, abort);
    if (this.stopRequested.has(task.id)) abort.abort();
    let created: { worktreePath: string; branchName: string; acpConfig: AcpProjectConfig | null } | null = null;
    try {
      if (!taskId && skills.length > 0) this.deps.repo.skills.saveTaskSkills(task.id, skills);
      const { worktreePath, branchName } = await this.deps.worktreeManager.createWorktree({
        repoPath: workspace.rootPath,
        baseBranch: fromCheckpoint?.commitSha ?? workspace.mainBranch,
        taskId: task.id,
        worktreeRoot: path.join(this.deps.dataDir, "worktrees", workspace.id)
      });
      this.deps.repo.setTaskWorktree(task.id, worktreePath, branchName);
      created = { worktreePath, branchName, acpConfig: null };
      // Before the bootstrap: the snapshot commit must never be on a branch that could be merged.
      if (fromCheckpoint) await this.deps.worktreeManager.unstageSnapshot(worktreePath);
      const acpConfig = loadAcpConfig(workspace.rootPath);
      created.acpConfig = acpConfig;
      writePrivateJson(this.startConfigFile(workspace.id, task.id), acpConfig);
      await this.allocatePort(task.id);
      const boot = await this.bootstrapManager.apply({
        repoPath: workspace.rootPath,
        worktreePath,
        config: acpConfig,
        allowCommands: commandsApproved(workspace, acpConfig),
        taskEnv: this.taskEnv(task.id),
        signal: abort.signal
      });
      if (boot.warnings.length > 0) this.warnOnce(task.id, boot.warnings.join("\n"));
      return {
        taskId: task.id,
        rawPrompt: prompt,
        profile,
        workspace,
        worktreePath,
        branchName,
        adapter,
        membership,
        attemptHandoffs: 0,
        triedMemberships: new Set(membership ? [membership.id] : []),
        steering: [],
        acpConfig,
        deniedAbsPaths: boot.deniedAbsPaths,
        diffCommentId: null,
        model: null,
        effort: null,
        tier: "balanced",
        score: null,
        approvedActions: new Set<string>(),
        circuitBreaker: null,
        skipVerification: false,
        skills
      };
    } catch (err: unknown) {
      const stopped = this.stopRequested.has(task.id);
      const error = stopped ? stoppedError(task.id) : toError(err);
      if (stopped) {
        // As in startRun.
        if (!taskId) this.setTaskStatus(task.id, "failed");
      } else if (!(taskId && ["REPO_DIRTY", "UNLANDED"].includes((err as { code?: string }).code ?? ""))) {
        // A queued DAG row waits out a dirty repo or a leftover branch instead of failing.
        this.emitEvent(task.id, null, "run.error", { message: error.message, code: "WORKTREE_ERROR" });
        this.setTaskStatus(task.id, "failed");
      }
      if (created) await this.rollbackWorktree(task.id, { ...created, workspace });
      throw error;
    } finally {
      this.startAborts.delete(task.id);
    }
  }

  // The ports are not bound yet, so choosing and recording a block must not interleave with another start.
  private allocatePort(taskId: string): Promise<void> {
    return this.choosePortBlock((base) => this.deps.repo.setTaskPortBase(taskId, base));
  }

  private choosePortBlock(record: (base: number) => void): Promise<void> {
    const next = this.portAllocation.then(async () => {
      record(await allocatePortBlock([...this.deps.repo.listPortBases(), ...this.checkPorts]));
    });
    this.portAllocation = next.catch(() => {});
    return next;
  }

  /** <dataDir>/checks holds nothing but the checkouts that publishes test; nobody else puts anything there. */
  checkDir(name: string): string {
    return path.join(this.deps.dataDir, "checks", name);
  }

  /** A port block, task id and test database for one run of the checks. release gives them up and deletes the database. */
  async checkEnv(name: string): Promise<{ env: Record<string, string>; release: () => Promise<void> }> {
    let portBase = 0;
    await this.choosePortBlock((base) => this.checkPorts.add(portBase = base));
    return {
      env: buildTaskEnv({ taskId: name, portBase, dataDir: this.deps.dataDir }),
      release: async () => {
        this.checkPorts.delete(portBase);
        await removeFolder(path.join(this.deps.dataDir, "tmp", name));
      }
    };
  }

  private async removeLeftChecks(dirs: string[]): Promise<void> {
    const checkouts = this.deps.repo.listWorkspaces().map((workspace) => workspace.rootPath);
    for (const dir of dirs) {
      if (isWithin(dir, checkouts)) continue;
      await this.deps.worktreeManager.removeCheckout(dir)
        .catch((err: unknown) => console.error(`[acp-daemon] could not remove ${dir}:`, err));
    }
    for (const root of checkouts) {
      await this.deps.worktreeManager.pruneWorktrees(root)
        .catch((err: unknown) => console.error(`[acp-daemon] could not prune the worktrees of ${root}:`, err));
    }
  }

  private taskEnv(taskId: string): Record<string, string> {
    const portBase = this.deps.repo.getTask(taskId)?.portBase;
    return portBase ? buildTaskEnv({ taskId, portBase, dataDir: this.deps.dataDir }) : {};
  }

  /** For a finished task: its worktree, branch, port and temp files are no longer needed. */
  async removeTaskWorktree(taskId: string, acpConfig: AcpProjectConfig | null): Promise<void> {
    const task = this.deps.repo.getTask(taskId)!;
    if (!task.worktreePath) return;
    const workspace = this.deps.repo.getWorkspace(task.workspaceId)!;
    await this.rollbackWorktree(taskId, { workspace, worktreePath: task.worktreePath,
      branchName: task.branchName ?? "", acpConfig });
    this.broadcast({ kind: "task.updated", task: this.deps.repo.getTask(taskId)! });
  }

  /**
   * The user's "delete this task's changes": folder and branch go, also with commits that are nowhere else.
   * Rejects with code CONFLICT while the task is at work, and when anything of the folder is left.
   */
  async discardTask(taskId: string): Promise<Task> {
    this.discardableTask(taskId);
    // A run paused for approval may still be on its way out. Not inside runExclusive: this waits for transitions itself.
    await this.waitForPausedRun(taskId);
    return this.runExclusive(taskId, () => this.finishDiscard(taskId));
  }

  private discardableTask(taskId: string): Task & { worktreePath: string } {
    const task = this.deps.repo.getTask(taskId);
    if (!task) throw Object.assign(new Error("Task not found"), { code: "NOT_FOUND" });
    if (["queued", "running", "verifying"].includes(task.status) || this.activeByTask.get(taskId)?.stopMode === "none") {
      throw conflict("The task is still working. Stop it first.");
    }
    if (task.mergeQueuedAt) throw conflict("The task is waiting to be merged. Stop it first.");
    if (!task.worktreePath) throw conflict("The task has no files to delete.");
    return { ...task, worktreePath: task.worktreePath };
  }

  /**
   * The part of discardTask that a restart repeats. Runs inside runExclusive.
   * confirmedHead is what a restart read from the mark; without it the user has just confirmed the branch as it is now.
   */
  private async finishDiscard(taskId: string, confirmedHead?: string): Promise<Task> {
    const task = this.discardableTask(taskId);
    if (this.activeByTask.has(taskId)) throw conflict("The task is still working. Stop it first.");
    const workspace = this.deps.repo.getWorkspace(task.workspaceId)!;
    let acpConfig: AcpProjectConfig | null = null;
    try {
      acpConfig = loadAcpConfig(workspace.rootPath);
    } catch (err: unknown) {
      // Only a fallback for the config the task was started with; a broken file must not keep the folder.
      console.error("[acp-daemon] .acp.yaml cannot be read:", err);
    }
    const failure = await this.rollbackWorktree(taskId, { workspace, worktreePath: task.worktreePath,
      branchName: task.branchName ?? "", acpConfig }, true, confirmedHead);
    this.pausedByTask.delete(taskId);
    // Also after a failure: part of the folder may be gone, so nothing may merge or continue it.
    for (const item of this.deps.repo.listInboxItems({ taskId, status: "pending" })) {
      const closed = this.deps.repo.resolveInboxItem(item.id, "rejected", "Task changes deleted")!;
      this.emitEvent(taskId, item.runId, "inbox.resolved", { inboxId: item.id, decision: "rejected", kind: item.kind });
      this.broadcast({ kind: "inbox.updated", item: closed });
    }
    // Not setTaskStatus: its listeners would wake the lead, which could start the deleted work again.
    const current = this.deps.repo.getTask(taskId)!;
    const updated = task.status === "done" ? current : this.deps.repo.updateTaskStatus(taskId, "failed")!;
    this.broadcast({ kind: "task.updated", task: updated });
    if (failure) throw conflict("The task's files could not be deleted. Close any program that uses them and try again.");
    // A merged task keeps them: cleaning up its folder does not undo its work.
    if (task.status !== "done") {
      await this.deps.checkpoints?.deleteAll(workspace, taskId)
        .catch((err: unknown) => console.error("[acp-daemon] restore points could not be deleted:", err));
    }
    this.emitEvent(taskId, null, "task.discarded", { summary: "Task changes deleted" });
    return updated;
  }

  /**
   * At startup: finishes the marked removals and deletes task folders that no task points at. Never throws.
   * A folder with a .git may hold work, so only a marked one is removed.
   */
  async retryPendingRemovals(): Promise<void> {
    // A Dirent of a link is no directory, so links are not followed.
    const folders = (dir: string) => fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name))
      : [];
    // Listed before anything is awaited: a publish that starts meanwhile must keep its checkout.
    const checkRoot = this.checkDir("");
    let leftChecks: string[] = [];
    let leftCheckData: string[] = [];
    try {
      if (fs.lstatSync(checkRoot, { throwIfNoEntry: false })?.isDirectory()) leftChecks = folders(checkRoot);
      // By name, as the test database of a check may outlive its checkout.
      leftCheckData = folders(path.join(this.deps.dataDir, "tmp")).filter((dir) => CHECK_NAME_RE.test(path.basename(dir)));
    } catch (err: unknown) {
      console.error("[acp-daemon] could not list what is left of publish checks:", err);
    }

    for (const task of this.deps.repo.listTasks()) {
      const mark = this.removeMarkFile(task.workspaceId, task.id);
      if (!task.worktreePath || !fs.existsSync(mark)) continue;
      try {
        await this.runExclusive(task.id, async () => {
          // A removal runs cleanup commands, which must not outlive the daemon.
          if (this.stopped) return;
          const workspace = this.deps.repo.getWorkspace(task.workspaceId);
          if (!workspace || !fs.existsSync(mark)) return;
          // Somebody worked in the folder after the removal failed; replaying it would delete that.
          if (await hasNewerFile(task.worktreePath!, fs.statSync(mark).mtimeMs)) {
            fs.rmSync(mark, { force: true });
            console.warn(`[acp-daemon] ${task.worktreePath} changed after its removal failed; it is kept`);
            return;
          }
          const [intent, head] = fs.readFileSync(mark, "utf8").split(" ");
          if (intent !== DISCARD_INTENT) return this.removeTaskWorktree(task.id, loadAcpConfig(workspace.rootPath));
          // A commit from staged changes leaves the files as they were, but the user never confirmed deleting it.
          const current = task.branchName ? await this.deps.worktreeManager.branchHead(workspace.rootPath, task.branchName) : null;
          if (current && current !== head) {
            fs.rmSync(mark, { force: true });
            console.warn(`[acp-daemon] ${task.branchName} may hold commits made after its discard was confirmed; it and ${task.worktreePath} are kept`);
            return;
          }
          await this.finishDiscard(task.id, head ?? "");
        });
      } catch (err: unknown) {
        console.error(`[acp-daemon] could not remove the work folder of ${task.id}:`, err);
      }
    }

    const root = path.join(this.deps.dataDir, "worktrees");
    try {
      const checkouts = this.deps.repo.listWorkspaces().map((workspace) => workspace.rootPath);
      const named = (dir: string, pattern: RegExp) => folders(dir).filter((child) => pattern.test(path.basename(child)));
      for (const dir of named(root, WORKSPACE_DIR_RE).flatMap((child) => named(child, TASK_DIR_RE))) {
        // The user may have put a checkout of their own here.
        if (isWithin(dir, checkouts)) continue;
        // By name, not by path: the data folder may have been moved since the task recorded it.
        const name = path.basename(dir).toLowerCase();
        const owned = this.deps.repo.listTasks().some((task) =>
          task.worktreePath && path.basename(task.worktreePath).toLowerCase() === name);
        if (owned || fs.existsSync(path.join(dir, ".git"))) continue;
        await removeFolder(dir).catch((err: unknown) => console.error(`[acp-daemon] could not remove ${dir}:`, err));
      }
      // Left by a service that stopped during the checks of a publish.
      if (leftChecks.length > 0) await this.removeLeftChecks(leftChecks);
      for (const dir of leftCheckData) {
        await removeFolder(dir).catch((err: unknown) => console.error(`[acp-daemon] could not remove ${dir}:`, err));
      }
    } catch (err: unknown) {
      console.error("[acp-daemon] work folder sweep failed:", err);
    }
  }

  private removeMarkFile(workspaceId: string, taskId: string): string {
    return path.join(this.deps.dataDir, "worktrees", workspaceId, `${taskId}${REMOVE_SUFFIX}`);
  }

  /** Whether dir is <dataDir>/worktrees/<workspace>/<task> and reached without a link. Nothing else is ever deleted. */
  private isTaskFolder(dir: string): boolean {
    const parts = path.relative(path.resolve(this.deps.dataDir, "worktrees"), path.resolve(dir)).split(path.sep);
    return parts.length === 2 && parts[0] !== ".." && !fs.lstatSync(path.dirname(dir), { throwIfNoEntry: false })?.isSymbolicLink();
  }

  /** The config the task was started with, or null if none was recorded or the record is damaged. */
  startConfig(workspaceId: string, taskId: string): AcpProjectConfig | null {
    try {
      return AcpProjectConfigSchema.nullable().parse(JSON.parse(fs.readFileSync(this.startConfigFile(workspaceId, taskId), "utf8")));
    } catch {
      return null;
    }
  }

  /** The config a task was started with. The user may change .acp.yaml, but cleanup must undo what the start did. */
  private startConfigFile(workspaceId: string, taskId: string): string {
    return path.join(this.deps.dataDir, "worktrees", workspaceId, `${taskId}${START_CONFIG_SUFFIX}`);
  }

  /**
   * Links are removed before the worktree so removal can never follow one into the parent repo.
   * Returns the error when the worktree could not be removed. acpConfig is only used if the start recorded none or the record is damaged.
   */
  private async rollbackWorktree(
    taskId: string,
    target: Pick<RunContext, "workspace" | "worktreePath" | "branchName" | "acpConfig">,
    discardCommits = false,
    confirmedHead?: string
  ): Promise<Error | null> {
    const { workspace, worktreePath, branchName } = target;
    const configFile = this.startConfigFile(workspace.id, taskId);
    let failure: Error | null = null;
    // A leftover still working in the folder would make Windows refuse the removal.
    await this.leftovers.get(taskId);
    this.leftovers.delete(taskId);
    const mark = this.removeMarkFile(workspace.id, taskId);
    let intent = "";
    try {
      if (discardCommits) {
        // Set first, so that the mark still says discard when the head cannot be read.
        intent = DISCARD_INTENT;
        const head = confirmedHead ?? (branchName ? await this.deps.worktreeManager.branchHead(workspace.rootPath, branchName) : null);
        if (head) intent += ` ${head}`;
      }
      fs.mkdirSync(path.dirname(mark), { recursive: true });
      fs.writeFileSync(mark, intent);
      // First: a refused removal must not have run the cleanup commands, as a waiting task is retried again and again.
      await this.deps.worktreeManager.assertRemovable(workspace.rootPath, worktreePath, branchName, discardCommits);
      await this.deps.closeTerminals?.(taskId);
      let { acpConfig } = target;
      let isDamaged = false;
      if (fs.existsSync(configFile)) {
        try {
          acpConfig = AcpProjectConfigSchema.nullable().parse(JSON.parse(fs.readFileSync(configFile, "utf8")));
        } catch (err: unknown) {
          isDamaged = true;
          console.error(`[acp-daemon] ${configFile} is damaged; using the current config:`, err);
        }
      }
      await this.bootstrapManager.cleanup({
        worktreePath,
        config: acpConfig,
        allowCommands: commandsApproved(workspace, acpConfig),
        taskEnv: this.taskEnv(taskId),
        allLinks: isDamaged
      });
      await this.deps.worktreeManager.removeWorktree(workspace.rootPath, worktreePath, branchName, true, discardCommits);
      // An earlier removal that failed half way leaves a folder git no longer knows.
      if (this.isTaskFolder(worktreePath)) await removeFolder(worktreePath);
      // The user is told the files are deleted, so they must be.
      if (discardCommits && fs.existsSync(worktreePath)) throw new Error(`${worktreePath} is still there`);
      this.deps.repo.clearTaskWorktree(taskId);
      fs.rmSync(configFile, { force: true });
      fs.rmSync(mark, { force: true });
    } catch (err: unknown) {
      failure = toError(err);
      console.error("[acp-daemon] worktree rollback failed:", err);
      try {
        // Kept for its commits, and from here on the user's to remove.
        if ((err as { code?: string }).code === "UNLANDED") fs.rmSync(mark, { force: true });
        // Dates the mark at the failure: what changes in the folder later is not this removal's doing.
        else fs.writeFileSync(mark, `${intent} ${new Date().toISOString()}`.trim());
      } catch (markErr: unknown) {
        console.error("[acp-daemon] could not update the removal mark:", markErr);
      }
    }
    try {
      // Released even when the worktree is still held open. Port first: a locked test database must not keep it reserved.
      this.deps.repo.setTaskPortBase(taskId, null);
      fs.rmSync(path.join(this.deps.dataDir, "tmp", taskId), { recursive: true, force: true });
    } catch (err: unknown) {
      console.error("[acp-daemon] task temp cleanup failed:", err);
    }
    return failure;
  }

  /** Reserves the next membership when a launch failed because its CLI is missing. */
  private nextAfterMissingBinary(context: RunContext, err: unknown, adapterFilter?: string): RunContext | null {
    const pool = this.deps.providerPool;
    if (!pool || !context.membership || !isMissingBinary(err, context.worktreePath)) return null;
    if (context.attemptHandoffs >= (this.deps.getMaxHandoffs?.() ?? pool.getMaxHandoffs())) return null;
    const next = pool.selectMembership({ adapterFilter, excludeIds: context.triedMemberships, ...this.accountOptions(context.tier) });
    if (!next) return null;
    const switched = this.switchMembership(context, next);
    pool.acquireSlot(next.id);
    return switched;
  }

  private switchMembership(context: RunContext, next: ProviderMembershipConfig): RunContext {
    return {
      ...context,
      adapter: this.resolveAdapter(next.adapter),
      membership: next,
      model: next.adapter === context.adapter.id ? context.model : this.deps.routingConfigLoader?.getConfig().tierModels[next.adapter]?.[context.tier] ?? null,
      attemptHandoffs: context.attemptHandoffs + 1,
      triedMemberships: new Set([...context.triedMemberships, next.id])
    };
  }

  /** The caller acquires the membership slot; this method releases it on every exit path. */
  private async launchRun(context: RunContext, request: LaunchRequest): Promise<TaskRun> {
    context = { ...context, circuitBreaker: this.newCircuitBreaker(), pauseReason: undefined };
    const { taskId, adapter, membership, worktreePath, branchName, workspace } = context;
    const releaseSlot = () => {
      if (membership) this.deps.providerPool!.releaseSlot(membership.id);
    };
    // An agent works in the folder again, so an earlier failed removal must not be repeated later.
    fs.rmSync(this.removeMarkFile(workspace.id, taskId), { force: true });

    let catalog: SkillCatalog | null;
    let readOnlyPaths: string[] | undefined;
    try {
      catalog = request.catalog === undefined ? await this.catalogFor(context) : request.catalog;
      readOnlyPaths = await this.deps.skills?.readOnlyPaths();
      // No await from here until the process is spawned, so a stop cannot be missed in between.
      if (this.stopRequested.has(taskId)) throw stoppedError(taskId);
    } catch (err) {
      releaseSlot();
      throw err;
    }
    const offered = catalog?.skills ?? [];

    const createRun = () => this.deps.repo.runInTransaction(() => {
      const r = this.deps.repo.createTaskRun({
        taskId,
        provider: adapter.id,
        pid: null,
        logPath: path.join(this.deps.dataDir, "runs", `${taskId}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.jsonl`),
        membershipId: membership?.id ?? null,
        handoffFromRunId: request.handoffFromRunId ?? null,
        model: context.model,
        // What really runs. The context keeps what was asked for, which a later adapter may be able to honour.
        effort: context.effort && (adapter.effectiveEffort?.(context.model, context.effort) ?? context.effort)
      });
      if (context.score !== null && r.effort) {
        this.deps.repo.insights.saveRunRouting(r.id, { score: context.score, tier: context.tier, effort: r.effort });
      }
      if (this.deps.skills) {
        this.deps.repo.skills.saveRunSkills(r.id, [
          ...context.skills.map((skill) => ({ ...skill, selected: true })),
          ...offered.map((skill) => ({ ...skill, selected: false }))
        ]);
      }
      this.deps.repo.setMergeQueuedAt(taskId, null);
      const t = this.deps.repo.updateTaskStatus(taskId, "running")!;
      return { updatedTask: t, tempRun: r };
    });
    let created: ReturnType<typeof createRun>;
    try {
      created = createRun();
    } catch (err) {
      releaseSlot();
      throw err;
    }
    const { updatedTask, tempRun } = created;

    if (context.diffCommentId) {
      const comment = this.deps.repo.setDiffCommentRun(context.diffCommentId, tempRun.id);
      if (comment) this.broadcast({ kind: "diff.comment.updated", comment });
    }

    let settingsFile: string | undefined;
    let mcpConfigFile: string | undefined;
    let restoreAgyMcp: (() => void) | undefined;
    const removeSettingsFile = () => {
      try {
        restoreAgyMcp?.();
      } catch (err: unknown) {
        console.error("[acp-daemon] restoring agy MCP config failed:", err);
      }
      restoreAgyMcp = undefined;
      for (const file of [settingsFile, mcpConfigFile]) {
        if (!file) continue;
        try {
          fs.unlinkSync(file);
        } catch {
          // Already gone
        }
      }
    };

    let writer: JsonlLogWriter | null = null;
    let settled = false;
    let resolveClosed: () => void = () => {};
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const failRun = async (err: Error) => {
      if (settled) return;
      settled = true;
      this.activeByTask.delete(taskId);
      try {
        writer?.close();
      } catch {
        // Ignore double close
      }
      releaseSlot();
      removeSettingsFile();
      const code = (err as NodeJS.ErrnoException).code ?? "SPAWN_ERROR";
      if (membership && this.deps.providerPool && isMissingBinary(err, worktreePath)) {
        this.deps.providerPool.markUnavailable(membership.id, err.message);
      }
      this.deps.repo.finishTaskRun(tempRun.id, "failed", null);
      this.emitEvent(taskId, tempRun.id, "run.error", { message: err.message, code });
      resolveClosed();
    };

    let cmd;
    let child;
    let spawnedAt = 0;
    try {
      writer = new JsonlLogWriter(tempRun.logPath);
      const endpoint = adapter.capabilities.supportsMcpInjection ? this.deps.getMcpEndpoint?.() : null;
      const registry = this.skillRegistry();
      const tools = registry ? selectMcpTools(registry, context.profile) : null;
      const mcpBridge = endpoint ? buildMcpBridge(endpoint, "worker", workspace.id, undefined, tools ?? undefined, tempRun.id) : undefined;
      const readOnly = context.profile === "cross_review";
      // Read again: the user may have turned the approval off since the task started.
      const testCommands = readOnly || adapter.id === "codex-cli" ? []
        : approvedTestCommands(this.deps.repo.getWorkspace(workspace.id) ?? workspace);
      const settings = buildCliSettingsPayload(adapter.id, [...daemonPrivatePaths(this.deps.dataDir), ...context.deniedAbsPaths],
        mcpBridge && { serverName: mcpBridge.serverName, readOnly }, readOnlyPaths, testCommands);
      // A long prompt is cut at its end, so the room for the hint is taken off first.
      const hint = [adapter.id === "antigravity-cli" && AGY_HINT, testCommands.length > 0 && testHint(testCommands)]
        .filter(Boolean).map((block) => `\n\n${block}`).join("");
      const hintCost = [...hint].reduce((sum, character) => sum + promptCost(character), 0);
      if (settings) {
        settingsFile = path.join(this.deps.dataDir, "runs", `${tempRun.id}-settings.json`);
        writePrivateJson(settingsFile, settings);
      }
      if (mcpBridge && adapter.id === "antigravity-cli") restoreAgyMcp = writeAgyMcpConfig(worktreePath, mcpBridge);
      if (mcpBridge && adapter.id === "claude-code") {
        mcpConfigFile = path.join(this.deps.dataDir, "runs", `${tempRun.id}-mcp.json`);
        writePrivateJson(mcpConfigFile, mcpConfigPayload(mcpBridge));
      }
      const input = {
        mcpConfigFile, mcpBridge,
        cwd: worktreePath, prompt: clampCliPrompt(request.promptText, MAX_PROMPT_CHARS - hintCost) + hint, settingsFile,
        addDirs: this.deps.skills && skillDirs(context.skills, offered),
        model: context.model ?? undefined, effort: context.effort ?? undefined,
        readOnly
      };
      cmd =
        request.resumeSessionId && adapter.capabilities.supportsSessionResume
          ? adapter.buildResumeCommand({
              ...input, sessionId: request.resumeSessionId
            })
          : adapter.buildCommand(input);
      const env = childEnv({ ...this.taskEnv(taskId), ...mcpBridge?.env, ...codexEnv(membership) });
      delete env.CLAUDECODE;
      const command = membership && cmd.command === adapter.binary ? membership.binary : cmd.command;
      spawnedAt = Date.now();
      child = spawnProcess(command, cmd.args, { cwd: cmd.cwd, env });
    } catch (err: unknown) {
      const error = toError(err);
      await failRun(error);
      throw error;
    }
    const log = writer;

    // Keep the error listener installed across the spawn handshake.
    let spawnError: Error | null = null;
    let ready = false;
    const spawned = await new Promise<boolean>((resolve) => {
      child.on("error", (err: Error) => {
        spawnError = err;
        if (!ready) {
          resolve(false);
        } else {
          void (async () => {
            if (settled) return;
            if (this.activeByTask.get(taskId)?.stopMode === "pause_inbox") return;
            await failRun(err);
            this.setTaskStatus(taskId, "failed");
            if (request.isInitial) await this.rollbackWorktree(taskId, context);
          })().catch((rollbackError: unknown) => {
            console.error("[acp-daemon] run rollback failed:", rollbackError);
          });
        }
      });
      child.once("spawn", () => resolve(true));
    });

    if (!spawned || spawnError || !child.pid) {
      const error = spawnError ?? new Error(`Failed to spawn adapter binary: ${cmd.command}`);
      await failRun(error);
      throw error;
    }

    ready = true;

    this.deps.repo.updateTaskRunPid(tempRun.id, child.pid);
    const run: TaskRun = { ...tempRun, pid: child.pid };
    const active: ActiveRun = {
      runId: run.id,
      pid: child.pid,
      stopMode: "none",
      closedPromise,
      externalSessionId: null,
      lastLogOffset: null,
      recentLines: [],
      recentErrorLines: [],
      context
    };
    this.activeByTask.set(taskId, active);

    this.broadcast({ kind: "task.updated", task: updatedTask });
    this.emitEvent(taskId, run.id, "run.started", { provider: adapter.id, pid: child.pid, branchName, tier: context.tier, skipVerification: context.skipVerification }, 0);
    if (request.routing) this.emitEvent(taskId, run.id, "routing.selected", request.routing);
    for (const { name } of request.addedSkills ?? []) this.emitEvent(taskId, run.id, "skill.selected", { name });
    if (catalog?.warning) this.warnOnce(taskId, catalog.warning);
    if (request.contextSummary) this.emitEvent(taskId, run.id, "context.compiled", request.contextSummary);

    // Fixed for the run, so read once.
    const runSkills = this.deps.skills ? this.deps.repo.skills.listRunSkills(run.id) : [];
    const wireStream = (stream: "stdout" | "stderr", readable: NodeJS.ReadableStream | null) => {
      if (!readable) return;
      const rl = readline.createInterface({ input: readable });
      rl.on("line", (line) => {
        if (settled) return;
        const { offset } = log.append({ ts: new Date().toISOString(), stream, line });
        active.lastLogOffset = offset;
        this.broadcast({ kind: "run.chunk", taskId, runId: run.id, stream, line, offset });
        const parsed = normalizeToolEvent(adapter.parseLine(line, stream));
        if (parsed.externalSessionId && !active.externalSessionId) {
          active.externalSessionId = parsed.externalSessionId;
          this.deps.repo.updateTaskRunSession(run.id, parsed.externalSessionId);
        }
        // Usage and limits are optional: reading them never changes how a run ends.
        try {
          const usage = adapter.readUsage?.(parsed.data);
          if (usage) this.deps.repo.insights.addRunUsage(run.id, usage);
          if (membership) this.deps.providerPool!.observeQuota(membership.id, adapter.readQuota?.(parsed.data, new Date()) ?? []);
        } catch (err: unknown) {
          console.error("[acp-daemon] usage could not be read:", err);
        }
        pushBounded(active.recentLines, line, MAX_RECENT_LINES);
        if (parsed.type === "run.error") {
          pushBounded(active.recentErrorLines, parsed.summary, MAX_RECENT_ERROR_LINES);
        } else if (stream === "stderr") {
          pushBounded(active.recentErrorLines, line, MAX_RECENT_ERROR_LINES);
        }
        if (parsed.highSignal) this.emitEvent(taskId, run.id, parsed.type, { summary: parsed.summary, stream }, offset);
        for (const name of skillsReadByEvent(parsed, runSkills)) {
          recordSkillUse({ repo: this.deps.repo, onBroadcast: (msg) => this.broadcast(msg) }, run.id, name);
        }
        if (active.stopMode === "none") this.checkEvent(active, parsed);
      });
    };

    wireStream("stdout", child.stdout);
    wireStream("stderr", child.stderr);

    // On "exit", not "close": a helper that inherited the output keeps "close" from ever coming.
    child.once("exit", () => {
      this.leftovers.set(taskId, killLeftovers(child.pid ?? 0, spawnedAt)
        .catch((err: unknown) => console.error("[acp-daemon] leftover cleanup failed:", err)));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      try {
        log.close();
      } catch {
        // Ignore double close
      }
      const finish = () => {
        this.activeByTask.delete(taskId);
        try {
          // Not before the files are saved: a freed slot starts the next task before a cooldown can be set.
          releaseSlot();
          this.handleClose(active, code);
        } finally {
          resolveClosed();
        }
      };
      active.exited = true;
      removeSettingsFile();
      const saves = this.deps.checkpoints && context.profile !== "cross_review";
      // Codex writes its limits to a file only; they are read before the next account is picked.
      const limitsOf = adapter.id === "codex-cli" && active.externalSessionId ? membership : null;
      if (!saves && !limitsOf) return finish();
      // The task stays active until the files are saved, so stop, steer, discard and shutdown wait for it.
      void (async () => {
        if (limitsOf) await this.readCodexLimits(limitsOf, active.externalSessionId!);
        if (saves) await this.saveCheckpoint(active);
        finish();
      })().catch((err: unknown) => console.error("[acp-daemon] run end failed:", err));
    });

    return run;
  }

  /** Never rejects: limits are optional. */
  private async readCodexLimits(membership: ProviderMembershipConfig, threadId: string): Promise<void> {
    try {
      this.deps.providerPool!.observeQuota(membership.id, await readCodexRollout(threadId, codexHomeOf(membership)));
    } catch (err: unknown) {
      console.error("[acp-daemon] codex limits could not be read:", err);
    }
  }

  /** Never rejects: a restore point that cannot be saved must not change how the run ends. */
  private async saveCheckpoint({ context, runId, lastLogOffset }: ActiveRun): Promise<void> {
    const { taskId, workspace } = context;
    try {
      // A helper the agent left behind may still be writing.
      await this.leftovers.get(taskId);
      await this.deps.checkpoints!.capture({
        task: this.deps.repo.getTask(taskId)!,
        workspace,
        // Also the current file, so that a path denied during the run is already left out.
        configs: [context.acpConfig, this.startConfig(workspace.id, taskId), loadAcpConfig(workspace.rootPath)],
        runId,
        eventId: this.deps.repo.listEventsByTask(taskId).at(-1)?.id ?? null,
        logOffset: lastLogOffset,
        label: `After run ${this.deps.repo.listTaskRuns(taskId).length}`
      });
    } catch (err: unknown) {
      const reason = scrubSecretsAndPii(toError(err).message).text.slice(0, 1000);
      this.emitEvent(taskId, runId, "task.warning", { summary: `A restore point could not be saved for this run. ${reason}` });
    }
  }

  private handleClose(active: ActiveRun, code: number | null): void {
    const { runId, context, stopMode } = active;
    const { taskId, membership } = context;

    if (stopMode !== "none") {
      this.deps.repo.finishTaskRun(runId, "stopped", code);
      this.emitEvent(taskId, runId, "run.stopped", { exitCode: code, by: stopMode });
      if (stopMode === "user") this.setTaskStatus(taskId, "failed");
      return;
    }

    if (code === 0) {
      this.deps.repo.finishTaskRun(runId, "completed", code);
      this.emitEvent(taskId, runId, "run.exited", { exitCode: code });
      this.markCommentAddressed(context.diffCommentId ?? this.deps.repo.findDiffCommentByRunId(runId)?.id);
      if (this.deps.verificationGate) {
        void this.withTransition(taskId, () => this.verifyCompletedRun(active)).catch((err: unknown) => {
          console.error("[acp-daemon] verification failed:", err);
          this.setTaskStatus(taskId, "failed");
        });
      } else {
        this.setTaskStatus(taskId, "done");
      }
      return;
    }

    const pool = this.deps.providerPool;
    let next: ProviderMembershipConfig | null = null;
    let failure: { errorClass: TaskRun["errorClass"]; summary: string } | undefined;
    if (pool && membership) {
      const rules = this.deps.getErrorRules?.() ?? pool.getErrorRules();
      const classified = context.adapter.classifyError(active.recentErrorLines.join("\n"), rules);
      failure = { errorClass: classified.errorClass, summary: classified.summary };
      if (classified.errorClass === "rate_limit") {
        if (!classified.modelScoped) pool.markCooldown(membership.id, classified.retryAfterSec, classified.summary);
        if (context.attemptHandoffs < (this.deps.getMaxHandoffs?.() ?? pool.getMaxHandoffs())) {
          next = pool.selectMembership({ excludeIds: context.triedMemberships, ...this.accountOptions(context.tier) });
        }
      }
    }

    this.deps.repo.finishTaskRun(runId, "failed", code, failure);
    this.emitEvent(taskId, runId, "run.exited", { exitCode: code });
    if (!next) {
      this.setTaskStatus(taskId, "failed");
      return;
    }

    pool!.acquireSlot(next.id);
    void this.withTransition(taskId, () => this.handoff(active, next)).catch((err: unknown) => {
      console.error("[acp-daemon] clean handoff failed:", err);
    });
  }

  private approvedActions(taskId: string): Set<string> {
    return new Set(this.deps.repo.listInboxItems({ taskId, status: "approved" })
      .filter((item) => item.kind === "permission" && typeof item.payload.fingerprint === "string")
      .map((item) => item.payload.fingerprint as string));
  }

  private checkEvent(active: ActiveRun, parsed: ParsedAdapterEvent): void {
    const hit = detectCriticalAction(parsed);
    if (hit && !active.context.approvedActions.has(hit.fingerprint)) {
      this.pauseRun(active, { kind: "permission", title: `Permission required: ${hit.kind}`,
        detail: hit.detail, fingerprint: hit.fingerprint }, { fingerprint: hit.fingerprint, kind: hit.kind });
      return;
    }
    const trip = active.context.circuitBreaker?.recordEvent(parsed);
    if (trip?.tripped) {
      this.pauseRun(active, { kind: "doom_loop", title: "Circuit breaker tripped",
        detail: `${trip.reason}: ${parsed.summary}\n${JSON.stringify(parsed.data)}`, fingerprint: trip.fingerprint },
      { fingerprint: trip.fingerprint, reason: trip.reason });
    }
  }

  private pauseRun(active: ActiveRun, reason: NonNullable<RunContext["pauseReason"]>, payload: Record<string, unknown>): void {
    active.stopMode = "pause_inbox";
    active.context = { ...active.context, pauseReason: reason };
    this.pausedByTask.set(active.context.taskId, active);
    this.openInbox(active.context.taskId, active.runId, reason.kind, reason.title, reason.detail, payload);
    active.pauseKill = killProcessTree(active.pid, 600).catch((err: unknown) => {
      if (this.activeByTask.get(active.context.taskId) === active) {
        this.emitEvent(active.context.taskId, active.runId, "run.error", { summary: `Unable to stop paused process: ${toError(err).message}` });
      }
    });
  }

  openInbox(taskId: string, runId: string | null, kind: InboxItem["kind"], title: string, detail: string, payload: Record<string, unknown>): InboxItem {
    const { item, task } = this.deps.repo.runInTransaction(() => ({
      item: this.deps.repo.createInboxItem({ taskId, runId, kind, title, detail: scrubSecretsAndPii(detail).text.slice(0, 4000), payload }),
      task: this.deps.repo.updateTaskStatus(taskId, "needs_approval")!
    }));
    if (kind === "doom_loop") this.emitEvent(taskId, runId, "circuit.tripped", { ...payload, summary: item.detail });
    this.emitEvent(taskId, runId, "inbox.created", { inboxId: item.id, kind, summary: item.detail });
    this.broadcast({ kind: "task.updated", task });
    this.broadcast({ kind: "inbox.updated", item });
    this.notifySettled(task);
    return item;
  }

  async resolveInboxItem(inboxId: string, decision: ResolveInboxInput["decision"], note?: string): Promise<{ item: InboxItem; task: Task }> {
    const repo = this.deps.repo;
    const initial = repo.getInboxItem(inboxId);
    if (!initial) throw new Error(`Inbox item ${inboxId} not found`);
    if (initial.status !== "pending") throw inboxConflict();
    const taskId = initial.taskId;
    // The user fixed the cause in their own checkout; no agent may be started for that.
    const backToMerge = initial.kind === "verification_failed" || (initial.kind === "merge_conflict" && initial.payload.retry === true);
    if (decision === "approved" && !backToMerge) {
      // Keep the item pending if the paused process cannot be stopped or no
      // membership is available yet. A later resolve request can safely retry.
      await this.waitForPausedRun(taskId);
      if (repo.getInboxItem(inboxId)?.status !== "pending") throw inboxConflict();
      const task = repo.getTask(taskId)!;
      if (this.transitioning.has(taskId) || this.activeByTask.has(taskId)) throw new Error(`Task ${taskId} is busy`);
      if (!task.worktreePath || !fs.existsSync(task.worktreePath)) throw new Error("Task worktree directory does not exist");
      if (this.deps.providerPool && !this.deps.providerPool.selectMembership()) throw new Error("No eligible provider membership is available");
    }
    const item = repo.runInTransaction(() => {
      if (repo.getInboxItem(inboxId)?.status !== "pending") throw inboxConflict();
      return repo.resolveInboxItem(inboxId, decision, note)!;
    });
    this.emitEvent(taskId, item.runId, "inbox.resolved", { inboxId, decision, kind: item.kind });
    this.broadcast({ kind: "inbox.updated", item });

    if (decision !== "approved") {
      this.pausedByTask.delete(taskId);
      const task = repo.getTask(taskId)!;
      if (task.status !== "done" && task.status !== "ready_to_merge") this.setTaskStatus(taskId, "failed");
    } else if (backToMerge) {
      this.setTaskStatus(taskId, "ready_to_merge");
    } else {
      await this.withTransition(taskId, () => this.continueInboxRun(item)).catch((err: unknown) => {
        this.setTaskStatus(taskId, "failed");
        throw err;
      });
    }
    return { item, task: repo.getTask(taskId)! };
  }

  private async waitForPausedRun(taskId: string): Promise<void> {
    await this.transitions.get(taskId);
    const paused = this.pausedByTask.get(taskId);
    if (paused && this.activeByTask.get(taskId) === paused) {
      await paused.pauseKill;
      if (this.activeByTask.get(taskId) === paused) await this.killRun(paused);
      await paused.closedPromise;
    }
  }

  private async continueInboxRun(item: InboxItem): Promise<void> {
    const { taskId } = item;
    const paused = this.pausedByTask.get(taskId);
    this.pausedByTask.delete(taskId);
    const task = this.deps.repo.getTask(taskId)!;
    const previous = this.deps.repo.listTaskRuns(taskId).find((run) => run.id === item.runId);
    const workspace = this.deps.repo.getWorkspace(task.workspaceId);
    if (!workspace || !task.worktreePath || !fs.existsSync(task.worktreePath)) throw new Error("Task worktree directory does not exist");
    if (this.activeByTask.has(taskId)) throw new Error(`Task ${taskId} is busy`);
    const pool = this.deps.providerPool;
    const routed = previous ? this.deps.repo.insights.runRouting(previous.id) : null;
    const membership = pool?.selectMembership({ preferredId: previous?.membershipId ?? undefined, ...this.accountOptions(routed?.tier) }) ?? null;
    if (pool && !membership) throw new Error("No eligible provider membership is available");
    const adapter = this.resolveAdapter(membership?.adapter ?? previous?.provider ?? DEFAULT_ADAPTER_ID);
    const acpConfig = loadAcpConfig(workspace.rootPath);
    const started = this.deps.repo.listEventsByTask(taskId).find((event) => event.runId === previous?.id && event.type === "run.started");
    const comment = previous ? this.deps.repo.findDiffCommentByRunId(previous.id) : null;
    const storedTier = started?.payload.tier;
    let context: RunContext = {
      taskId, profile: task.profile, workspace, worktreePath: task.worktreePath,
      // After a restart as well, the fix of a comment needs the comment. Resolving a conflict is not that fix.
      rawPrompt: comment && item.kind !== "merge_conflict" ? buildDiffCommentPrompt(comment, task.prompt) : task.prompt,
      branchName: task.branchName ?? "", attemptHandoffs: 0, triedMemberships: new Set(), steering: [],
      diffCommentId: comment?.id ?? null,
      tier: storedTier === "fast" || storedTier === "frontier" ? storedTier : "balanced",
      skipVerification: started?.payload.skipVerification === true,
      model: previous?.model ?? null, effort: previous?.effort ?? null, score: routed?.score ?? null, skills: [],
      ...paused?.context,
      adapter, membership, acpConfig,
      deniedAbsPaths: this.bootstrapManager.collectDeniedAbsPaths(workspace.rootPath, task.worktreePath, acpConfig),
      approvedActions: this.approvedActions(taskId), circuitBreaker: null, pauseReason: undefined
    };
    if (previous?.provider !== adapter.id) {
      context = { ...context, model: this.deps.routingConfigLoader?.getConfig().tierModels[adapter.id]?.[context.tier] ?? null };
    }
    if (membership) pool!.acquireSlot(membership.id);
    // The fix of an outside comment keeps to what was approved during it.
    if (context.diffCommentId && this.deps.repo.getDiffComment(context.diffCommentId)?.externalId) {
      const approved = item.kind === "permission" ? [item.payload.fingerprint as string] : [];
      context.approvedActions = new Set([...paused?.context.approvedActions ?? [], ...approved]);
    }
    let slotOwnedHere = membership !== null;
    try {
      if (item.kind === "merge_conflict") {
        try {
          await this.deps.worktreeManager.startConflictMerge(task.worktreePath, workspace.mainBranch);
        } catch (err) {
          // Uncommitted work blocks the merge, e.g. after a failed commit hook. The agent fixes that first.
          console.error("[acp-daemon] conflict merge did not start:", err);
        }
      }
      const continuation = await this.prepareInboxContinuation(context, item, previous, paused?.recentLines ?? []);
      if (this.stopRequested.has(taskId)) throw new Error(`Task ${taskId} was stopped during continuation`);
      slotOwnedHere = false;
      await this.launchRun(continuation.context, continuation.request);
      if (this.stopRequested.has(taskId)) await this.killActive(taskId);
    } catch (err) {
      if (slotOwnedHere) pool!.releaseSlot(membership!.id);
      throw err;
    }
  }

  private async prepareInboxContinuation(
    context: RunContext,
    item: InboxItem,
    previous: TaskRun | undefined,
    recentLines: string[]
  ): Promise<{ context: RunContext; request: LaunchRequest }> {
    const { adapter, membership, acpConfig } = context;
    context = await this.withTaskSkills(context);
    let resumeSessionId: string | null = null;
    let prompt: Pick<LaunchRequest, "promptText" | "catalog">;
    let contextSummary: ContextSummary | undefined;
    if (item.kind === "permission") {
      if (adapter.capabilities.supportsSessionResume && previous?.provider === adapter.id && previous.membershipId === (membership?.id ?? null)) {
        resumeSessionId = previous.externalSessionId;
      }
      const reason = `User approved the requested action: ${item.detail}`;
      prompt = resumeSessionId
        ? { promptText: `${reason}\nContinue the original task.`, catalog: await this.resumedCatalog(context, previous?.id) }
        : await this.handoffPrompt(context, recentLines, reason);
    } else if (item.kind === "merge_conflict") {
      // Resolving a conflict edits files and is not the previous run's comment fix.
      context = { ...context, profile: "quick_fix", diffCommentId: null, approvedActions: this.approvedActions(context.taskId) };
      prompt = await this.handoffPrompt(context, recentLines, `The branch could not be merged into ${context.workspace.mainBranch}. ` +
        `Fix the cause; where the worktree has conflict markers, resolve them keeping the intent of both sides. ` +
        `Listed files without conflict markers (binary files, or modified on one side and deleted on the other) also need an explicit decision: ` +
        `keep, replace or delete each one.\n${item.detail}`);
    } else {
      const escalation = classifyEscalation(item.detail);
      if (escalation === "logic_error") {
        const tiers: ModelTier[] = ["fast", "balanced", "frontier"];
        const tier = tiers[Math.min(tiers.indexOf(context.tier) + 1, tiers.length - 1)]!;
        const effort = EFFORT_ORDER[Math.min(EFFORT_ORDER.indexOf(context.effort ?? "medium") + 1, EFFORT_ORDER.length - 1)]!;
        context = { ...context, tier, effort, model: this.deps.routingConfigLoader?.getConfig().tierModels[adapter.id]?.[tier] ?? null };
      }
      const comment = context.diffCommentId ? this.deps.repo.getDiffComment(context.diffCommentId) : null;
      const { prompt: background } = this.deps.repo.getTask(context.taskId)!;
      const compiled = escalation === "context_error"
        // Only the first few words are searched for: the reviewer's and the file's name, not the headings around them.
        ? await compileContext({ repoPath: context.worktreePath, prompt: comment ? `${comment.body}\n${path.posix.basename(comment.filePath)}\n${background}` : context.rawPrompt,
            tokenBudget: this.tokenBudget + 2000, denyPaths: acpConfig?.env.denyPaths })
        : null;
      const expanded = compiled ? `\n\n# Repository Context\n${compiled.compiledText}` : "";
      const reserve = Math.min(EXPANDED_CONTEXT_ROOM, promptCost(expanded));
      const rawPrompt = compiled && comment && context.rawPrompt.endsWith(background)
        ? context.rawPrompt.slice(0, context.rawPrompt.length - background.length) + fit(background, BACKGROUND_ROOM)
        : context.rawPrompt;
      const handoff = await this.handoffPrompt({ ...context, rawPrompt }, recentLines, `Circuit breaker approved: ${item.detail}`, reserve);
      prompt = handoff;
      if (compiled) {
        // Reserve space for expanded context while retaining the reason, original
        // task and current diff at the beginning of the Clean Handoff. Skills do not count: chosen ones must stay whole.
        const { promptText, catalog } = handoff;
        const chosen = selectedBlock(context.skills);
        // The last text that must stay: the chosen skills, which follow the task, or else the comment that is being fixed.
        const last = chosen || (comment ? rawPrompt : "");
        const head = promptCost(promptText.slice(0, promptText.indexOf(last) + last.length));
        const limit = Math.min(8000 + head + promptCost(catalog?.block ?? ""), MAX_PROMPT_CHARS - reserve);
        // The catalog, the diff and the output make room for the context, the chosen skills do not.
        prompt = { catalog, promptText: clampCliPrompt(promptText, chosen ? Math.max(limit, head + CUT_MARK) : limit) + expanded };
        contextSummary = compiled.summary;
      }
    }
    return { context, request: {
      ...prompt, resumeSessionId, contextSummary,
      handoffFromRunId: item.kind === "doom_loop" ? item.runId ?? undefined : undefined
    } };
  }

  private async collectEvidence(task: Task, workspace: Workspace, runId: string | null, membershipId: string | null, skipVerification: boolean, diff: string): Promise<{ artifact: Artifact; evidence: EvidenceBundlePayload }> {
    if (!this.deps.verificationGate || !task.worktreePath) throw new Error("Verification is unavailable for this task");
    const acpConfig = loadAcpConfig(workspace.rootPath);
    const evidence = await this.deps.verificationGate.run({
      task, workspace, worktreePath: task.worktreePath, acpConfig,
      commandsApproved: verificationCommandsApproved(workspace, acpConfig), diff,
      primaryMembershipId: membershipId, skipVerification, taskEnv: this.taskEnv(task.id),
      stopRequested: () => this.stopped || this.stopRequested.has(task.id)
    });
    const artifact = this.persistEvidence(task.id, runId, evidence);
    this.deps.playbooks?.record(task, evidence.checks);
    return { artifact, evidence };
  }

  private persistEvidence(taskId: string, runId: string | null, evidence: EvidenceBundlePayload): Artifact {
    const artifact = this.deps.repo.createArtifact({ taskId, runId, kind: "evidence_bundle", title: "Evidence bundle", payload: evidence });
    this.broadcast({ kind: "artifact.created", artifact });
    this.emitEvent(taskId, runId, "verification.completed", { artifactId: artifact.id, checks: evidence.checks.length,
      highFindings: evidence.audit?.findings.filter((finding) => finding.severity === "high").length ?? 0 });
    return artifact;
  }

  private async verifyCompletedRun(active: ActiveRun): Promise<void> {
    await null;
    const { context, runId } = active;
    const { taskId, worktreePath } = context;
    this.setTaskStatus(taskId, "verifying");
    try {
      const task = this.deps.repo.getTask(taskId)!;
      const workspace = this.deps.repo.getWorkspace(task.workspaceId)!;
      const diff = await this.deps.worktreeManager.getDiff(worktreePath, workspace.mainBranch);
      if (context.profile === "cross_review" && !diff) {
        // The answer is the result: there is nothing to verify or merge.
        this.setTaskStatus(taskId, "done");
        await this.removeTaskWorktree(taskId, context.acpConfig);
        return;
      }
      const { artifact, evidence } = await this.collectEvidence(task, workspace, runId, context.membership?.id ?? null, context.skipVerification, diff);
      const trip = context.circuitBreaker?.checkDiffLines(evidence.diffLineCount);
      if (trip?.tripped) {
        this.pausedByTask.set(taskId, active);
        this.openInbox(taskId, runId, "doom_loop", "Diff limit exceeded", `${trip.reason}: ${evidence.diffLineCount} changed lines`, { fingerprint: trip.fingerprint, reason: trip.reason });
      } else if (evidence.checks.every((check) => check.ok) && !evidence.audit?.findings.some((finding) => finding.severity === "high")) {
        // A clean exit is not proof of work: an agent that was denied a permission ends the same way.
        if (diff) this.setTaskStatus(taskId, "ready_to_merge");
        else this.openInbox(taskId, runId, "verification_failed", "Nothing was changed",
          "The agent finished without changing any file. It may have been blocked, for example by a denied permission. Check the activity before accepting.",
          { artifactId: artifact.id, noChanges: true });
      } else {
        this.openInbox(taskId, runId, "verification_failed", "Verification requires approval", "One or more verification checks or high-severity audit findings require review.", { artifactId: artifact.id });
      }
    } catch (err: unknown) {
      const summary = scrubSecretsAndPii(toError(err).message).text.slice(0, 4000);
      const artifact = this.persistEvidence(taskId, runId, { checks: [], riskyFiles: [], diffLineCount: 0,
        audit: { reviewerMembershipId: null, reviewerAdapter: null, sameMembershipFallback: false, summary,
          findings: [{ severity: "high", summary }] } });
      this.openInbox(taskId, runId, "verification_failed", "Verification failed", summary, { artifactId: artifact.id });
    }
  }

  async runManualVerify(taskId: string): Promise<Artifact> {
    const task = this.deps.repo.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    if (this.activeByTask.has(taskId) || this.transitioning.has(taskId) || task.status === "queued" || task.status === "running" || task.status === "verifying") throw new Error(`Task ${taskId} is busy`);
    const workspace = this.deps.repo.getWorkspace(task.workspaceId);
    if (!workspace || !task.worktreePath || !fs.existsSync(task.worktreePath)) throw new Error("Task worktree directory does not exist");
    return this.withTransition(taskId, async () => {
      const last = this.deps.repo.listTaskRuns(taskId).at(-1);
      const diff = await this.deps.worktreeManager.getDiff(task.worktreePath!, workspace.mainBranch);
      const { artifact } = await this.collectEvidence(task, workspace, last?.id ?? null, last?.membershipId ?? null, false, diff);
      return artifact;
    });
  }

  private async handoff(from: ActiveRun, next: ProviderMembershipConfig): Promise<void> {
    // Yield so the transition is fully registered before listeners can react to run.handoff.
    await null;
    const { taskId, membership } = from.context;
    const announce = (toId: string) =>
      this.emitEvent(taskId, from.runId, "run.handoff", {
        summary: `Rate limit: ${membership!.id} to ${toId}`,
        fromMembershipId: membership!.id,
        toMembershipId: toId
      });
    let reservedId: string | null = next.id;
    try {
      announce(next.id);
      let context = this.switchMembership(await this.withTaskSkills(from.context), next);
      for (;;) {
        const prompt = await this.handoffPrompt(context, from.recentLines, `Rate limit on ${membership!.id}`);
        if (this.stopRequested.has(taskId)) {
          this.deps.providerPool!.releaseSlot(reservedId!);
          this.setTaskStatus(taskId, "failed");
          return;
        }
        reservedId = null;
        try {
          await this.launchRun(context, { ...prompt, handoffFromRunId: from.runId });
          break;
        } catch (err: unknown) {
          const fallback = this.nextAfterMissingBinary(context, err);
          if (!fallback) throw err;
          context = fallback;
          reservedId = fallback.membership!.id;
          announce(reservedId);
        }
      }
      if (this.stopRequested.has(taskId)) await this.killActive(taskId);
    } catch (err: unknown) {
      if (reservedId) this.deps.providerPool!.releaseSlot(reservedId);
      this.setTaskStatus(taskId, "failed");
      throw err;
    }
  }

  private markCommentAddressed(commentId: string | undefined): void {
    if (!commentId || this.deps.repo.getDiffComment(commentId)?.status !== "open") return;
    const comment = this.deps.repo.updateDiffCommentStatus(commentId, "addressed")!;
    this.broadcast({ kind: "diff.comment.updated", comment });
  }

  private async handoffPrompt(context: RunContext, recentLines: string[], reason: string, reserve = 0): Promise<Required<Pick<LaunchRequest, "promptText" | "catalog">>> {
    let diff: string;
    try {
      diff = await this.deps.worktreeManager.getDiff(context.worktreePath, context.workspace.mainBranch);
    } catch {
      diff = "(diff unavailable; inspect the worktree directly)";
    }
    // For this account: another CLI loads other skills by itself.
    const catalog = await this.catalogFor(context);
    const promptText = buildCleanHandoffPrompt({
      originalPrompt: context.rawPrompt,
      diff: scrubSecretsAndPii(diff).text,
      recentLines: recentLines.map((line) => scrubSecretsAndPii(line).text),
      reason,
      // The new session knows nothing of the first prompt.
      chosenSkills: selectedBlock(context.skills),
      catalog: catalog?.block,
      skills: this.skillsText(context.profile, context.rawPrompt) || undefined,
      steering: context.steering,
      reserve,
      constraints:
        context.profile === "cross_review"
          ? "Do not edit files. This task is a read-only cross-review."
          : undefined
    });
    return { promptText, catalog };
  }

  setTaskStatus(taskId: string, status: Task["status"]): void {
    const previous = this.deps.repo.getTask(taskId)?.status;
    const task = this.deps.repo.updateTaskStatus(taskId, status)!;
    this.broadcast({ kind: "task.updated", task });
    if (previous !== status) this.notifySettled(task);
  }

  private notifySettled(task: Task): void {
    if (!["ready_to_merge", "done", "failed", "needs_approval"].includes(task.status)) return;
    try {
      this.deps.onTaskSettled?.(task);
    } catch (err: unknown) {
      console.error("[acp-daemon] task settled listener failed:", err);
    }
  }

  /** For conditions that are met again on every attempt. */
  private warnOnce(taskId: string, summary: string): void {
    const isKnown = this.deps.repo.listEventsByTask(taskId).some((event) => event.type === "task.warning" && event.payload.summary === summary);
    if (!isKnown) this.emitEvent(taskId, null, "task.warning", { summary });
  }

  emitEvent(
    taskId: string,
    runId: string | null,
    type: EventType,
    payload: Record<string, unknown>,
    logOffset: number | null = null
  ): void {
    const event = this.deps.repo.appendEvent({ taskId, runId, type, payload, logOffset });
    this.broadcast({ kind: "event", event });
  }
}
