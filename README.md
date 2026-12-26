# Quiver

*A local desktop workspace for Claude Code, Codex, and your coding CLIs — isolated work folders, smart quota routing, one-click rollbacks, and verified Draft PRs.*

Quiver drives the command line tools you already use (Claude Code, Codex CLI, Antigravity CLI), signed in with your own subscriptions.

## Highlights

- **Isolated work folders and a check gate.** Every task works in its own copy of your project (a git worktree). Your project's checks run before the result is ready to merge.
- **Restore points and early conflict warnings.** Each run leaves a restore point; **Try again from here** starts a new task from it, and the old task stays as it is. You are warned when a task starts to conflict with your main branch.
- **Account limits and routing suggestions.** Routine work moves to an emptier account before a limit is hit, and your real runs suggest a better model or effort per task size.
- **Notes from repeated mistakes.** When the same check fails the same way again and again, keep a note about it in the project notes or in `AGENTS.md`.
- **From GitHub issue to draft pull request.** Start a task from an issue, open a draft pull request, and send line comments back to the agent, all through your local `gh`.
- **One place for skills.** Give every tool the same instructions (`SKILL.md` packages), for all projects or for one. Type `/` to add one to a task.

**Local, with no extra API bill.** Quiver runs on your computer. It has no server of its own and needs no API key, so it adds no API charges. Your tools still talk to their own providers and count against your subscription limits.

## Screenshots

A chat with the task it started:

![A chat reply with a task card and the changed lines beside it](assets/screenshots/chat-task-card.png)

A comment on a changed line:

![The changes panel with a comment being written on one line](assets/screenshots/diff-comment.png)

The plan of a task before it runs, with the AI accounts:

![The plan preview above the composer and the AI accounts in the sidebar](assets/screenshots/plan-preview.png)

The skills of a project, before they are allowed:

![The Skills page asking to allow the skill of a project, above the built-in ones](assets/screenshots/skills.png)

## Install and run your first task

**v0.5.1 is verified on Windows.** macOS and Linux support comes in later releases.

### 1. Install the tools it drives

You need Windows, [git](https://git-scm.com/) and at least one of these command line tools, installed and signed in with your own subscription:

| Tool | Install | Sign in |
| --- | --- | --- |
| Codex CLI | `npm install -g @openai/codex` | `codex login` |
| Claude Code | `npm install -g @anthropic-ai/claude-code` | `claude auth login` |
| Antigravity CLI | see <https://antigravity.google> | run `agy` |

The `npm` commands need Node.js. The app itself brings its own.

### 2. Download and install

Download `Quiver-Setup-<version>.exe` from the [Releases](https://github.com/Gnesh97/quiver/releases) page and run it. Releases up to 0.4.0 carry the project's first name, `gnsh-orchestrator-Setup-<version>.exe`.

The installer is **not code signed**, so Windows SmartScreen may say "Windows protected your PC". If you downloaded the file from the page above, choose **More info**, then **Run anyway**.

### 3. Run your first task

On the first start a setup window opens:

1. **Check your AI accounts.** The app looks for the tools above. If you have just installed one and it is not found, open **Settings**, choose **Stop background service and quit**, then open the app again.
2. **Pick a project folder.** It must be a local git repository without uncommitted changes. Tasks work in separate copies of it.
3. **Run your first safe check.** Keep the suggested prompt or write your own, choose **Preview**, then **Run**.

Open **Changes** to see what a task did. When the task is ready to merge, **Add to merge queue** is in **Checks & Review**.

## Account limits, routing suggestions and repeated problems

- **Account limits.** The app reads how full each account is when its tool reports it (Claude Code and Codex CLI), and counts its own runs otherwise. Routine work moves to an emptier account before a limit is hit; an account you pick yourself is always used. The thresholds are `quota.criticalRatio` and `quota.minHeadroomGain` in `providers.yaml`.
- **Routing suggestions.** In **Settings > Usage & routing**, real runs of the last 30 days suggest a change to the model or effort of a task size. **Apply** changes that rule in `routing.yaml`; the file before the change is kept in `routing.yaml.bak`.
- **Repeated problems.** When the same check fails the same way in three different tasks, the **Notes** tab offers to keep a note about it, in the project notes or in the project's `AGENTS.md`. Commit `AGENTS.md` afterwards, so that new tasks see it.

## GitHub issues and pull requests

These need the [GitHub CLI](https://cli.github.com/) (`gh`), signed in with `gh auth login`, and a project whose `origin` is on github.com. The app uses that sign-in and stores no GitHub password or token. Without it, the rest of the app works as before.

- **Start from an issue.** **From issue** reads the issue and its comments. Comments of people who are not an owner, member or collaborator of the repository are left out unless you include them.
- **Open a draft pull request.** In **Checks & Review**. The project's checks run first.
- **Review comments.** **Get review comments** brings in the line comments of the pull request, without the replies, outdated ones and ones on removed lines. It skips people who are not an owner, member or collaborator unless you include them, and marks their comments. Nothing runs until you choose **Ask agent to fix** on one; **Update pull request** then sends the fix.

What is sent to GitHub, only after you confirm: the task's branch (every commit of it, with its message and files) and, when the pull request is opened, a title and a description with the check results, the review summary and the issue number. The app never posts comments, never merges and never force-pushes. Text read from issues and comments is written by other people: it is given to your agent marked as untrusted, so read it before you ask for a fix.

## Skills

A skill is a folder with a `SKILL.md` file: instructions that an agent opens when a task calls for them. **Skills** in the sidebar lists the ones that come with Quiver, yours for all projects, and the ones in the project's `.quiver/skills` folder.

- **Use one.** Agents see a short list of the skills that are turned on and open what fits. To send one along yourself, type `/` in the message box and choose it. The task shows which skills were added and used.
- **Skills of a project.** They stay off until you open each one with **Read** and choose **Trust this project's skills**. Only the ones you have read are allowed. When one changes later, for example after a `git pull`, Quiver asks again. After you add or edit one, commit it before you start a new task.
- **Skills your AI tools already have.** Quiver finds them and leaves them alone until you choose: **Move to Quiver** (the original goes to a backup folder, and you can undo it), **Keep where it is** or **Ignore**.
- **Install from GitHub.** **Add skill > Add from GitHub** takes a link to the skill's folder or its `SKILL.md`. You can read every text file first, and nothing is installed until you choose **Install**. A download that holds what looks like a secret, or characters that cannot be seen, is refused.

Downloads from GitHub work without a sign-in, but GitHub limits how many requests it answers that way. For a higher limit, or a private repository, sign in with `gh auth login`. Quiver itself never runs the scripts in a skill; an agent may, if you let it.

## Structure

- `apps/daemon` — Local background service managing sessions, SQLite migrations, and CLI process execution (`node-pty`, `better-sqlite3`).
- `apps/desktop` — Electron desktop client built with React 19, Vite, Tailwind CSS v4, `@xterm/xterm`, and CodeMirror 6.
- `packages/shared` — Shared Zod schemas and cross-package contracts.
- `packages/core` — Core orchestration logic and deterministic state transitions.
- `packages/adapters` — CLI adapters, output parsers, and error classifiers.
- `config` — Runtime and workspace configuration files.

## Commands

Requires Node.js >= 22.12 and `pnpm`.

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm test:e2e
```

`pnpm test:e2e` drives the built app in a real window with a stand-in for the AI tool, so it needs `pnpm build` first (on Linux without a display, run it with `xvfb-run`). With `E2E_SCREENSHOTS=1` it also renews the pictures above. CI runs on Windows only; the macOS and Linux builds run when the `ci-other-os` workflow is started by hand.

`pnpm test:adapters` checks the installed CLIs with your own subscription, and with your own CLI settings, MCP servers and hooks. See [CONTRIBUTING.md](CONTRIBUTING.md).

Run the desktop app after building:

```bash
pnpm --filter @acp/desktop start
```

## Upgrading and uninstalling

The background service (the daemon) keeps running after you close the window, so tasks can finish. Before you upgrade or uninstall, open **Settings** and choose **Stop background service and quit** (on macOS it is also in the File menu). The installer and the uninstaller do not end a running service: they ask you to stop it first, and with `/S` they exit with code 2.

## Notes

- If the daemon does not start, read `daemon.log` in its data directory: `data/` in this repository, or `data` in the app's user data directory when installed (`%APPDATA%\gnsh-orchestrator` on Windows; the folder keeps the project's first name, so that upgrades find it).
- Development moves one version at a time. The rules are in [CONTRIBUTING.md](CONTRIBUTING.md).
- Orchestration targets existing local CLI subscriptions rather than raw third-party HTTP API keys.
- Agent workers run as the same OS user as the daemon, so they are not isolated from it beyond each CLI's own sandbox and deny rules.

## License

GNU Affero General Public License v3.0 (AGPL-3.0) — see [LICENSE](LICENSE).
