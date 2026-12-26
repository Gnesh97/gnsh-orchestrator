function claudePathForms(absPath: string): string[] {
  const posix = absPath.replace(/\\/g, "/");
  // Claude Code silently ignores `Read(C:/...)` on Windows, so drive letters become `/c/...`.
  const rooted = posix.replace(/^([A-Za-z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`);
  return rooted.startsWith("/") ? [`/${rooted}`, rooted] : [rooted];
}

// A folder rule alone does not reach the files inside the folder.
const withDescendants = (p: string) => {
  const dir = p.replace(/[\\/]+$/, "");
  return [dir, `${dir}/**`];
};

function denyRules(adapterId: string, paths: string[], readOnlyPaths: string[]): string[] {
  if (adapterId === "antigravity-cli") {
    return [
      ...paths.flatMap((p) => [`read_file(${p})`, `write_file(${p})`]),
      ...readOnlyPaths.flatMap(withDescendants).map((p) => `write_file(${p})`)
    ];
  }
  if (adapterId === "claude-code") {
    const writes = (p: string) => [`Edit(${p})`, `Write(${p})`];
    return [
      ...paths.flatMap(claudePathForms).flatMap((p) => [`Read(${p})`, ...writes(p)]),
      // Claude Code never matches Write() rules; Edit() covers every file-writing tool.
      ...readOnlyPaths.flatMap(claudePathForms).flatMap(withDescendants).map((p) => `Edit(${p})`)
    ];
  }
  return [];
}

// Codex has no rules: its sandbox already runs commands inside the worktree.
function allowRules(adapterId: string, commands: string[]): string[] {
  // Claude Code uses either shell on Windows.
  if (adapterId === "claude-code") return commands.flatMap((c) => [`Bash(${c})`, `PowerShell(${c})`]);
  if (adapterId === "antigravity-cli") return commands.map((c) => `command(${c})`);
  return [];
}

export function buildCliSettingsPayload(
  adapterId: string,
  deniedAbsPaths: string[],
  mcp?: { serverName: string; readOnly: boolean },
  readOnlyPaths: string[] = [],
  /** Command lines the CLI may run without asking. */
  allowedCommands: string[] = []
): Record<string, unknown> | null {
  const clean = (paths: string[]) => paths.map((p) => p.trim()).filter(Boolean);
  const deny = denyRules(adapterId, clean(deniedAbsPaths), clean(readOnlyPaths));
  // Headless agy auto-denies MCP tools without an allow rule.
  const agyMcp = adapterId === "antigravity-cli" ? mcp : undefined;
  if (agyMcp?.readOnly) deny.push("write_file(*)", "command(*)", "unsandboxed(*)");
  const allow = [...(agyMcp ? [`mcp(${agyMcp.serverName}/*)`] : []), ...allowRules(adapterId, allowedCommands)];
  if (deny.length === 0 && allow.length === 0) return null;
  return {
    permissions: {
      ...(allow.length > 0 ? { allow } : {}),
      ...(deny.length > 0 ? { deny: Array.from(new Set(deny)) } : {})
    }
  };
}
