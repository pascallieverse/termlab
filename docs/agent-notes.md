# Agent CLI notes

What Termlab relies on from each agent CLI, as verified on the development Mac on 2026-11-12:
with `--help`, the CLIs' own files, the binaries themselves, and **live runs through Termlab**
(`crates/termlab-core/examples/live_probe.rs`). **"Differs"** marks places where the original
build prompt was out of date.

| Agent | Version | Installed | Live-tested through Termlab |
|---|---|---|---|
| Claude Code (`claude`) | 2.1.322 | yes | yes: launch, trust dialog, permission prompt, hooks, resume id, transcript usage |
| Codex CLI (`codex`) | 0.167.0 | yes | yes: launch, trust dialog, sandbox approval, `notify`, rollout discovery, usage |
| Mistral Vibe (`vibe`) | 3.0.3 | yes | yes: launch, approval dialog, status |
| Antigravity CLI (`agy`) | 1.5.6 | yes | no: not signed in on the dev machine |
| OpenCode (`opencode`) | 1.3.3 | yes | partly (2026-11-30): launch, `--prompt`, session id from its database; no model answered (free quota used up), so no permission prompt yet |
| Gemini CLI (`gemini`) | 0.68.0 | yes | no: flags from `--help`, session files read from disk (2026-11-30) |
| Copilot CLI (`copilot`) | 1.0.117 | no | no: flags from `--help` of the npm package |
| Grok Build (`grok`) | 2.0.31 | no | no: flags from its documentation (docs.grok.com/build, 2026-12-29) |
| Amp (`amp`) | 2026-11-30 | no | no: flags from `--help` |
| Qwen Code (`qwen`) | 0.29.1 | no | no: flags from `--help` |
| Droid (`droid`) | 1.23.0 | no | no: flags from `--help` |
| Goose (`goose`) | 1.61.1 | no | no: flags from the release build's help |
| Crush (`crush`) | 0.104.0 | no | no: flags from `--help` |
| Aider (`aider`) | 0.86.2 | no | no: flags from its source (last release Feb 2026) |

The agents not installed on the development Mac show **Unverified** in Settings › Agents
until someone runs them; their adapters say what each flag rests on.

**Differs:** the prompt asked for Gemini CLI. Google ended Gemini CLI sign-in for individual
accounts ("This client is no longer supported for Gemini Code Assist for individuals… migrate to
the Antigravity suite"), so the Gemini adapter was replaced by the Antigravity CLI (`agy`). Its
monogram is `AG`, in the Gemini colours.

## Answering permission prompts (verified live)

All three agents tested show prompts as a list with a selection marker. Termlab reads the list
off its headless screen, moves the marker with the arrow keys to the wanted option and presses
Enter; it denies with Esc. It never guesses positions: if the option isn't on screen, the
button errors out.

- **Claude Code**, folder-trust dialog (first run in a folder). It is *unnumbered*, and the
  default is the negative option:
  ```
   ❯ No, exit
     Yes, I trust this folder
   Enter to confirm · Esc to cancel
  ```
  Pressing Enter blindly would exit Claude. "Allow once" sends ↓ then Enter.
- **Claude Code**, tool permission (`Do you want to proceed?`): numbered `❯ 1. Yes`,
  `2. Yes, and always allow access to … from this project`, `3. Yes, and switch to auto mode`,
  `4. No`, then `Esc to cancel · Tab to amend`. Option 3 changes the session's mode, so no button
  maps to it.
- **Codex**, trust dialog: `› 1. Trust and continue` / `2. Back to Agent Command Center`.
- **Codex**, sandbox escalation: `Would you like to run the following command?`, a
  `Reason: …?` line, the command, then `› 1. Yes, proceed (y)`,
  `2. Yes, and don't ask again for commands that start with … (p)`,
  `3. No, and tell Codex what to do differently (esc)`. **Codex keeps redrawing an unchanged
  screen while it waits**, so a prompt on screen beats "recent output" in the heuristics, and
  activity means "the visible text changed", not "bytes arrived".
- **Vibe**: a framed dialog with `↑↓/jk navigate  Enter select  Esc reject`. Vibe also redraws
  while idle.

These screens are test fixtures in `crates/termlab-core/src/status.rs`.

## Loading sessions Termlab didn't start

"Load existing sessions…" (sidebar, palette, empty state) opens the Resume tab with
**Everywhere on this Mac**. Everything below is read-only.

- **Past sessions:**
  - Claude Code: every `~/.claude/projects/*/*.jsonl`. The folder is the transcript's own
    `cwd`, because the directory-name encoding is lossy.
  - Codex: every top-level rollout in `~/.codex/sessions`.
  - Mistral Vibe: `~/.vibe/logs/session/session_*/meta.json` (`session_id`,
    `environment.working_directory`) plus the first user message in `messages.jsonl`.
- **Import** adds them to Termlab as ended sessions, adding each folder as needed. Sessions
  whose folder no longer exists are skipped. **Resume here** then runs the agent's resume
  command (`claude --resume`, `codex resume`, `vibe --resume`).
- **Running now:** `claude agents --json` (2.1.322) lists live Claude sessions:
  `[{"id":"<short>","sessionId","cwd","kind":"background"|"interactive","name","state":"working"|"blocked"|"done",…}]`.
  - Background sessions get **Attach**, which runs `claude attach <short id>` in a Termlab
    terminal. The session keeps running when that terminal closes.
  - Interactive sessions open in another terminal window can't be attached to.
- **Double-client guard:** Termlab refuses to resume a conversation that is running elsewhere,
  because two clients on one conversation would interleave.
- Claude's per-process files in `~/.claude/sessions/` hold tokens; Termlab doesn't read them and
  uses `claude agents --json` instead.

## Claude Code

- Model: `--model <alias|full name>` (aliases `opus`, `sonnet`, `haiku`, `fable`).
- Permissions: `--permission-mode` takes `acceptEdits`, `auto`, `bypassPermissions`, `manual`,
  `dontAsk`, `plan`.
  - **Differs:** there is no `default` any more. `manual` replaced it; the CLI maps `manual` to
    `default` internally.
  - Mapping: Ask first → `manual`, Auto-edit → `acceptEdits`, Full auto → `bypassPermissions`.
- **New:** `--session-id <uuid>` fixes Claude's session id at launch. Termlab passes its own
  session UUID, so the resume id is known before any hook fires.
- Resume: `--resume <id>`. Fork: `--resume <id> --fork-session`; the new id arrives via the
  SessionStart hook.
- First message: positional `[prompt]`; Termlab inserts `--` first when it starts with `-`.
- Hooks: `--settings <file-or-json>` loads extra settings for this run only. Termlab writes its
  own `hooks/claude-settings.json` in its data dir and never touches `~/.claude/settings.json`.
  - Registered events (all present in 2.1.322's hook schema): `SessionStart`,
    `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`, `Notification`,
    `Stop`, `SessionEnd`.
  - **New, used:** `PermissionRequest` fires when the permission dialog is shown, with
    `tool_name` and `tool_input`; that's the approval bar's detail line (`$ touch probe.txt`).
  - `Notification` has a `notification_type`: `permission_prompt` means Needs you, while
    `idle_prompt` ("Claude is waiting for your input") means Idle.
  - The payload carries `session_id` and `transcript_path`. `Stop` carries
    `last_assistant_message`.
  - Hook stdout is fed back to the model for some events, so `termlab-hook` never prints.
- Transcripts: `~/.claude/projects/<encoded>/<session-id>.jsonl`.
  - Encoding: every character that isn't `[A-Za-z0-9]` becomes `-`.
  - `"type":"ai-title"` lines carry a title.
  - Usage repeats on every content-block line of a message, so it is de-duplicated by message id.
- **Inherited-session markers.** When the process that launched Termlab is itself a Claude Code
  session, variables like `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_SESSION_ID` and
  `CLAUDE_CODE_MESSAGING_TOKEN` leak into the environment. Claude then prints "Transcript saving
  is off — inherited CLAUDE_CODE_CHILD_SESSION marker". Termlab strips those markers (and
  Codex's equivalents) before launching agents, and keeps configuration variables.
- Billing: `claude auth status --json` reports `authMethod: "claude.ai"` and
  `subscriptionType` for a Pro/Max login. `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` in the
  environment mean API-key billing; Termlab shows the warning and then a dollar cost from
  first-party list prices.
- Context window: current Claude models have 1M tokens (Haiku 4.5 has 200K).

## Switching Claude Code to a sub-agent (verified live, 2.1.325)

Once a session has background agents, Claude draws a list under its input box: `main` first,
then the *running* agents in launch order. Finished agents drop out of the list. Rows show
each agent's latest activity, not its description.

```
──────────────────────────────────── Alpha probe ─   ← label: the agent in view
❯ Message @general-purpose…
────────────────────────────────────────────────────
  ↑/↓ to select · ctrl+x ctrl+k to stop all agents

  ◯ main
❯ ⏺ general-purpose  Alpha probe     8s · ↓ 44.7k tokens
  ◯ general-purpose  Beta probe      7s · ↓ 44.4k tokens
```

- `⏺` marks the agent in view and `❯` marks the list's cursor.
- ↓ on an empty input moves into the list. ↑/↓ move the cursor and Enter views that agent;
  the list keeps focus. Esc goes back to the input and doesn't interrupt anything. Typing `x`
  in the list stops an agent.
- A long list scrolls, with `↑ N more` / `↓ N more` rows.

Clicking a sub-agent in the sidebar (`viewSubagent`) presses one key at a time, waiting after
each for the screen to show where the cursor went, so it can't overshoot. It then presses
Enter, checks the label on the input box against the agent's description, and finishes with
Esc. The label is the description even while the row shows activity.

- **Which row it tries first:** a row still showing the description, then the agent's
  position in Termlab's list. Agents start and finish all the time, so the two lists don't
  always line up. When the label doesn't match, it tries the other rows. If none matches, it
  puts back the agent that was in view.
- **Clicking the session's own row** goes back to `main`.
- **It refuses while a permission prompt is showing.** There, the arrow keys would move the
  prompt's selection instead.
- **Code:** the parser is `claude_agent_panel` in `adapter/claude.rs`, and the keys are sent
  by `PanelDriver` in `service.rs`.

## Codex CLI

- Model: `-m, --model`. Models listed in `~/.codex/models_cache.json` (non-hidden `slug`s) are
  offered.
- Approvals:
  - **Differs:** there is no `--full-auto`.
  - `-a` takes only `on-request` or `never`; the sandbox is
    `-s read-only|workspace-write|danger-full-access`.
  - Mapping: Ask first → `-s read-only -a on-request`; Auto-edit →
    `-s workspace-write -a on-request`; Full auto → `-s danger-full-access -a never`.
  - Full auto can't stay in `workspace-write`: that sandbox keeps `.git` read-only and blocks
    the network, and with `-a never` Codex can't ask to leave it, so `git commit` fails with
    `Operation not permitted`.
- Resume: `codex resume [options] <SESSION_ID> [PROMPT]`. Fork: `codex fork <SESSION_ID>`.
- Status: `-c 'notify=["<termlab-hook>", "codex", "notify"]'` overrides `notify` for that run
  only; `~/.codex/config.toml` is untouched.
  - Codex calls it with a JSON argument: `{"type":"agent-turn-complete","thread-id":…}`.
  - **`notify` also fires for side threads** (e.g. title generation), with thread ids that have
    no rollout. Termlab ignores notifications for any thread but the session's own, and a
    hook's "Idle" yields once the agent prints again.
  - Codex's `hooks` feature exists but needs persisted hook trust, so Termlab doesn't use it.
- Session id: Codex picks its own. Termlab finds it in the newest top-level rollout file in the
  folder created after the session started (`~/.codex/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`,
  whose first line is `session_meta`). Subagent rollouts (`thread_source: "subagent"`) are
  skipped. Titles come from `~/.codex/session_index.jsonl`.
- Usage: the last `event_msg`/`token_count` gives `last_token_usage`, `total_token_usage` and
  `model_context_window`.
- Billing: `codex login status` prints "Logged in using ChatGPT" for a subscription. With
  `OPENAI_API_KEY`/`CODEX_API_KEY` set, Termlab warns but shows no dollar figure, because it has
  no verified OpenAI price table.
- Code-mode `exec` tool calls wrap shell commands as `tools.exec_command({cmd:"…"})`; the
  Timeline extracts the command.

## Mistral Vibe

- **Differs:** no model flag. The model is `active_model` in `~/.vibe/config.toml`, so the New
  session dialog shows "Set in Mistral Vibe's own config".
- Approvals: `--agent ask|accept-edits|auto-approve`. In Vibe's runtime, `ask` is the policy that
  asks before every tool. `accept-edits` is the default.
- Resume: `--resume <SESSION_ID>`. Vibe picks its own id. Termlab finds it in Vibe 3's session
  store, `~/.vibe/logs/session/unified/<session_id>/meta.json`, which has `session_id`,
  `start_time`, `environment.working_directory` and a generated `title`. The older
  `session_<date>_<time>_<id>/` layout is read too. Vibe writes a conversation only once it
  has a message, so a session with no messages can't be resumed.
- Status: screen heuristics. The live run showed `[Subscription] Pro` in Vibe's banner.
- Sub-agents (verified against 3.2.4): each gets its own `unified/child-<hex>/` folder with no
  `meta.json`, so they never count as conversations. Its `listing-summary.json` has
  `entry.session` with `id`, `parentSessionId`, `title` (usually null), `preview` (the task,
  often "Task: …"), `status.type` (`idle`, `running`, `blocked` on an approval, `failed`,
  `archived`), `createdAt` and `updatedAt` in ms. The parent's `meta.json` `child_sessions`
  stayed empty in the live run, so Termlab looks for children by `parentSessionId`.

## Antigravity CLI (`agy`)

- Installed with Google's script `https://antigravity.google/cli/install.sh`. The script was read
  before running. It verifies a SHA-512 from Google's manifest, installs `~/.local/bin/agy`, and
  runs `agy install`, which **appended a PATH line to `~/.zprofile`, `~/.bash_profile` and
  `~/.profile`**.
- Model: `--model`. `agy models` needs a signed-in CLI.
- Permissions: Ask first → no flag (the default asks); Auto-edit → `--mode accept-edits`;
  Full auto → `--dangerously-skip-permissions`.
- First message: `-i/--prompt-interactive <text>`. Resume: `--conversation <ID>`; the id isn't
  known at launch.
- **Hooks aren't used.** `agy` reads hooks only from `~/.gemini/config/hooks.json` (shared with
  the Antigravity desktop app) or `.agents/hooks.json` in the project, and `--settings` only
  takes settings.json keys. Using either file would mean editing global config or the user's
  repo, which hard requirement 5 rules out, so status comes from the screen heuristics.
- API-key variables: `GEMINI_API_KEY`, `GOOGLE_API_KEY`.

## OpenCode (`opencode`)

Verified against opencode 1.3.3 (`--help`, its bundled code, its database, and live launches
through Termlab on 2026-11-30).

- Installed at `~/.opencode/bin/opencode` by OpenCode's own installer. It updates itself.
- Model: `-m, --model <provider/model>`. Suggestions are the favourite and recent models in
  `~/.local/state/opencode/model.json` (`favorite` / `recent`, `{providerID, modelID}`).
- First message: `--prompt <text>`. Verified live: the TUI submits it straight away.
- Resume: `-s, --session <id>`. Fork: `-s <id> --fork`.
- **No permission flag.** `OPENCODE_PERMISSION` holds JSON that OpenCode merges over the
  `permission` section of the user's config, for that run only. OpenCode's defaults allow
  every tool except `.env` reads, `external_directory` (leaving the project) and `doom_loop`
  (repeated identical calls), which ask. Permission rules are a list where the last match
  wins, and the user's config (with this variable merged in) is appended after each agent's
  own rules, so a key set here overrides an agent's restriction (the plan agent denies
  `edit`). Mapping:
  - Ask first → `{"edit":"ask","bash":"ask","webfetch":"ask"}` (in plan mode, edits ask
    instead of being refused).
  - Auto-edit → `{"bash":"ask","webfetch":"ask"}`.
  - Full auto → `{"bash":"allow","webfetch":"allow","external_directory":"allow","doom_loop":"allow"}`.
    `edit` is left alone so plan mode still refuses edits; an `edit: ask` in the user's own
    config still asks.
- **Storage:** SQLite, `$XDG_DATA_HOME/opencode/opencode.db` (default
  `~/.local/share/opencode/`, on macOS too), or `OPENCODE_DB`. Termlab opens it read-only.
  - `session`: `id` (`ses_…`), `parent_id` (set on sub-agent sessions), `directory`,
    `title`, `time_created` / `time_updated` (ms), `time_archived`.
  - A new session's title is the placeholder `New session - <ISO time>` until OpenCode
    generates one; Termlab ignores the placeholder.
  - Session id: OpenCode writes the session row when the first message is sent. Termlab takes
    the oldest unclaimed top-level session in the folder created since the Termlab session
    started (verified live).
  - Sub-agents: sessions whose `parent_id` is the session's, titled
    `<task> (@<agent> subagent)`. One is done when its newest message is a completed
    assistant reply whose `finish` isn't `tool-calls`.
  - Usage: every assistant message's `data` has `tokens` (`input`, `output`, `reasoning`,
    `cache.read`, `cache.write`), `cost`, `providerID` and `modelID`. Context windows come
    from OpenCode's models.dev cache, `~/.cache/opencode/models.json`
    (`<provider>.models.<model>.limit.context`).
- Status: screen heuristics. OpenCode's events are only reachable from a JS plugin, which
  would mean adding one to the user's config. The permission dialog (read from the TUI code,
  not yet seen live) has the header `△ Permission required` and the choices `Allow once`,
  `Allow always`, `Reject` side by side with no selection marker, so Termlab shows Needs you
  but no approval buttons; Esc rejects.
- Images: Ctrl+V (`input_paste` keybind) pastes the clipboard, images included.
- No API-key billing warning: OpenCode uses many providers, with keys from its own
  `auth.json` as well as the environment.
- `OPENCODE` and `OPENCODE_PID` are set inside OpenCode's own processes and are stripped
  like the other inherited-session markers.

## What Termlab reads from Claude Code's own files and status line

Read-only, verified against Claude Code 2.1.296 to 2.1.323:

- **`/rename` and `/color`**: Claude appends `{"type":"custom-title","customTitle":…}` and
  `{"type":"agent-color","agentColor":…}` lines to the session's transcript. Termlab follows
  the transcript incrementally and applies the newest of each. Colours: red, blue, green,
  yellow, purple, orange, pink, cyan; `default` clears it.
- **Sub-agents**: `<session id>/subagents/agent-<id>.jsonl` next to the transcript, each with
  an `agent-<id>.meta.json` (`name`, `description`, `agentType`, `model`). A transcript whose
  last line is an assistant message with `stop_reason: end_turn` has reported back.
  Codex: a child rollout's `session_meta.source.subagent.thread_spawn` names its
  `parent_thread_id` and `agent_nickname`; a rollout ending in `task_complete` is done.
- **Plan limits** (what `/usage` shows): Claude Code passes `rate_limits` to the status line
  command (`five_hour` / `seven_day`, each with `used_percentage` and `resets_at` in Unix
  seconds; subscribers only, after a session's first response). Termlab's own settings file
  (the one passed with `--settings`) registers `termlab-hook claude StatusLine`, which
  forwards the data and prints a one-line summary. If the user has a status line of their
  own, Termlab's command forwards quietly and then runs theirs. Per-model weekly limits
  aren't in this data. Sessions Termlab attaches to (started by Claude's own background
  service) don't use Termlab's settings, so they don't report.

## Plan limits: where each agent's numbers come from

- **Claude Code** (verified against 2.1.323): the full report, including per-model weeks,
  comes from a `get_usage` control request. Termlab starts
  `claude -p --input-format stream-json --output-format stream-json --verbose
  --no-session-persistence --strict-mcp-config --settings '{"disableAllHooks":true}'`,
  writes `{"type":"control_request","request_id":…,"request":{"subtype":"get_usage"}}` and
  reads the `control_response`. No prompt is sent. `response.rate_limits.limits[]` holds
  `{kind: weekly_all | weekly_scoped, percent, resets_at, scope.model.display_name}`.
  Claude marks this report experimental, so unknown kinds are shown under their own name.
  Asked every 5 minutes while a Claude session is live, and when the usage panel opens.
  The status line (above) updates the 5-hour and weekly numbers in between.
- **Codex** (verified against 0.169): asked directly through `codex app-server` (JSON-RPC
  over stdio): `initialize`, `initialized`, then `account/rateLimits/read`, which answers
  with `rateLimits.primary` / `.secondary` (`usedPercent`, `windowDurationMins`, `resetsAt`).
  No thread is started. Asked every 2 minutes while a Codex session is live, and when the
  usage panel opens. Fallback: every `token_count` event in a rollout carries
  `rate_limits.primary` / `.secondary` with `used_percent`, `window_minutes` (300 = 5 hours,
  10080 = a week) and `resets_at` in Unix seconds. Termlab reads the newest rollout.
- **Mistral Vibe** (verified against 3.2.4): asked through `vibe-app-server` (installed
  next to `vibe`; JSON-RPC over stdio, one message per line, run with
  `--disable-external-monitoring`): `initialize`, `initialized`, `session/start` with
  `kind: "ephemeral"` (a throwaway session: never saved, listed or counted) and
  `agentConfig.cwd`, then `account/read` with that `sessionId`. The answer's `account` has
  `status` (`ready`, `missing_key`, `unauthorized`, `unavailable`), `plan.title` ("Pro";
  `plan.name` is Mistral's "INDIVIDUAL") and `budget` (`usagePercentage` of the monthly
  Vibe Code allowance, `resetAt`, `paygEnabled`). Vibe reads the budget from Mistral's
  `GET /v1/billing/budget` (`vibe_budget`) with its own key, which lives in the macOS
  keychain (service `ai.mistral.vibe`); going through Vibe spares Termlab a keychain
  prompt. `budget` is null on API plans, for members without the
  `see_org_inference_usage` permission and on self-hosted platforms. About 2 seconds;
  asked every 5 minutes while a Vibe session is live, and when the usage panel opens.
  Before 3.2 (no `vibe-app-server`) only the plan is known, from Vibe's cache of
  `/api/vibe/whoami` (`~/.vibe/whoami_cache.json`, newest entry, `plan_name`).
- **Antigravity** (verified against 1.5.32, signed in): `agy usage --json` (about 2.5
  seconds, asks Google) prints one JSON line with `status: "SUCCESS"` and
  `command.data.groups[]`: each group (`name` "Gemini Models"; its models share the limits)
  has `buckets[]` with `id`, `name` ("Weekly Limit Remaining"), `window` ("weekly"),
  `remaining_fraction` (0 = used up) and `reset_time`. Termlab shows `1 - remaining_fraction`
  as the percentage used; a lone weekly bucket is "Current week", several are named after
  their group. No plan name is given. Asked every 5 minutes while an Antigravity session is
  live, and when the usage panel opens. When it gives no quota (signed out, or an agy
  before `usage`), `agy models` tells signed in from signed out: it answers "Please sign
  in…" when signed out.
- **Sub-agent steps**: a Claude sub-agent's transcript marks every line `isSidechain`; a
  Codex sub-agent's rollout is read only if its `parent_thread_id` is the session's.

## Global instructions: each agent's user-level file

Settings › Agents › Global instructions keeps one text in every installed agent's own
instructions file, between `<!-- termlab:global-instructions … -->` and
`<!-- /termlab:global-instructions -->` (`crates/termlab-core/src/instructions.rs`). Only the
block is Termlab's; the rest of the file is left byte for byte, writes go through symlinks, and
CRLF files stay CRLF. Files of agents that aren't installed are never created, only cleaned up.

| Agent | File | Moved by | Checked |
|---|---|---|---|
| Claude Code | `~/.claude/CLAUDE.md` | `CLAUDE_CONFIG_DIR` | installed 2.1.347 |
| Codex | `~/.codex/AGENTS.override.md` if it has text, else `~/.codex/AGENTS.md` (only one is read) | `CODEX_HOME` | source, 0.177.4 |
| Gemini CLI | `~/.gemini/GEMINI.md`, or the first name in `context.fileName` of `~/.gemini/settings.json` | `GEMINI_CLI_HOME` (stands in for the home folder) | installed bundle |
| Antigravity | `~/.gemini/GEMINI.md` (also reads `~/.gemini/AGENTS.md` and `~/.gemini/config/…`; symlinks to one file are read once) | none | installed `agy` |
| OpenCode | the **first that exists** of `~/.config/opencode/AGENTS.md`, `~/.claude/CLAUDE.md`. Termlab never creates its own file, since that would cut off Claude's; while it has none it shares Claude's | `XDG_CONFIG_HOME`; `OPENCODE_DISABLE_CLAUDE_CODE(_PROMPT)` drops the fallback | installed binary |
| Copilot CLI | `~/.copilot/copilot-instructions.md` | `COPILOT_HOME` | docs, 1.0.126 |
| Qwen Code | `~/.qwen/QWEN.md` (also loads `~/.qwen/AGENTS.md`) | `QWEN_HOME` | source, 0.30.1 |
| Amp | `~/.config/amp/AGENTS.md` (also `~/.config/AGENTS.md`) | none documented | docs |
| Droid | `~/.factory/AGENTS.md` | none | docs |
| Goose | `~/.config/goose/.goosehints`; Windows `%APPDATA%\Block\goose\config\.goosehints` | `GOOSE_PATH_ROOT` (`<root>/config/`), `XDG_CONFIG_HOME` | source, 1.63.0 |
| Mistral Vibe | `~/.vibe/AGENTS.md` | `VIBE_HOME` | installed, source |
| Crush | `~/.config/crush/CRUSH.md` (default of `options.global_context_paths`) | `CRUSH_GLOBAL_CONFIG`, `XDG_CONFIG_HOME` | source (main) |
| Grok Build | `~/.grok/AGENTS.md` (also reads the other rule file names there, `~/.grok/rules/*.md` and, unless turned off, `~/.claude/rules/` and `~/.cursor/rules/`) | `GROK_HOME` | docs, 2026-12-29 |
| Aider | none: only files listed under `read:` in `~/.aider.conf.yml` | | source, 0.86.0 |

Checked 2026-12-15. "installed" means the string was found in the binary or bundle on the
development Mac.

## Sessions survive a background-service restart

An agent runs in a terminal owned by `termlabd`, and a terminal can't outlive its owner. When
the service stops (quit, update, crash), it marks the sessions that were running, and its next
start resumes each one with the agent's own resume command, at its last terminal size. Attached
Claude background sessions are re-attached instead. Resuming only reopens the conversation and
sends no prompt. Sessions whose agent never saved a conversation (no session id) stay ended,
and the UI says why.

## Agent updates: "Restart to update"

An agent that is updated keeps running its old program in sessions that were already open.
Claude Code says so itself in its terminal ("Update installed · Restart to update"); the other
agents say nothing. Termlab shows a **Restart to update** button on such a session. It never
looks online for new versions: it only compares what is installed with what the session runs.

- **Sessions Termlab started (all agents):** at start, Termlab notes the real file behind the
  agent's command (Claude Code's `~/.local/bin/claude` is a link into
  `~/.local/share/claude/versions/<version>`, which its updater re-points; Homebrew and npm
  installs are links too) and that file's modification time. Every 30 seconds it checks whether
  the command now leads to another file, or to the same file replaced in place. The button stops
  the process and resumes the same conversation with the agent's resume command.
- **Claude background sessions Termlab is attached to:** the attach command is only a window
  onto a session that Claude's own background service runs, so the program to compare is the
  worker's. `claude agents --json` (2.1.325) gives each session's `pid`; the file that process
  runs comes from `/proc/<pid>/exe` on Linux and `lsof -a -p <pid> -d txt -Fn` on macOS (first
  `n…` line). Seen live on 16 Nov 2026: workers started on 12 and 13 Nov still ran
  `versions/2.1.322` and `versions/2.1.323` while 2.1.325 was installed.
- **`claude respawn <id>`** (2.1.325; help text: "Restart a background session (or all of them)
  so it picks up the current Claude binary") is what the button runs for those. Verified live on
  a throwaway background session: it prints `respawned <id>`, exits 0 after about 1.4 s, the
  session keeps its session id and conversation and gets a new `pid` and `startedAt`, and a
  client attached with `claude attach` exits with "Session <id> has exited — run `claude attach
  <id>` to resume it". Termlab then attaches again.
- Not verified live: a restart-to-update for Codex, Vibe and Antigravity (none of them had an
  update installed under a running session); they use the same check and the same resume path
  as any restart.

## Platforms

| | Status |
|---|---|
| macOS, Apple Silicon | Where everything in this file was verified. Intel Macs are not supported. |
| Linux, x86-64 | The daemon and `termlab-hook` compile and link (cross-compiled from macOS). Not started on a Linux machine yet; the app itself is first compiled by CI. |
| Windows, x86-64 | The daemon, `termlab-hook` and the app compile (cross-compiled from macOS). Not started on a Windows machine yet, and no agent flag in this file has been checked there. |

What differs outside macOS, all unverified on a real machine:

- **Local connections.** tokio has no Unix sockets on Windows, so the app⇄daemon and
  hook→daemon connections are named pipes there (`crates/termlab-core/src/transport.rs`).
  The pipe name is derived from the socket's path. A named pipe's default permissions let
  other accounts on the same machine connect read-only, so on Windows the daemon sends
  nothing on a connection until the client has sent a request.
- **Environment.** Linux asks the login shell for its environment as macOS does (`$SHELL`,
  else `/bin/sh`). A Windows app inherits the user's environment, so it is used as it is;
  variable names are upper-cased (`Path` → `PATH`) and the home folder is `USERPROFILE`.
- **Claude Code hooks on Windows.** Its docs (code.claude.com/docs/en/hooks, read
  2026-11-16) say a hook's `command` string runs through Git Bash, or PowerShell when Git
  Bash isn't installed. One string can't be right for both, so on Windows Termlab writes
  hooks in the documented exec form (`"command": "<termlab-hook.exe>", "args": ["claude",
  "<Event>"]`), which starts the program without a shell.
- **Claude Code status line on Windows.** Same two shells, and no exec form. Termlab sets
  its status line only when the path to `termlab-hook.exe` has no spaces (written with
  forward slashes, which both shells read the same) and the user has none of their own;
  otherwise theirs is left alone and plan limits come only from the usage request.
- **Agents installed as `.cmd` scripts** (npm on Windows) are started through `cmd.exe /d
  /c`. Arguments containing `& | < > ^ % !` are refused, because the command interpreter
  would act on them.
- **"Restart to update" for attached sessions** needs the worker's executable: `/proc` on
  Linux, `lsof` on macOS, not looked up on Windows (the button doesn't appear there for
  attached sessions).
- **Stopping the daemon.** Windows has no SIGTERM: the daemon stops on the app's request or
  when idle, and the installer ends it with `taskkill` because Windows can't replace a
  running program (its sessions stop; resumable ones come back).
- **GPU use in the system monitor.** macOS reads the graphics driver's counter with `ioreg`.
  Linux reads `gpu_busy_percent` (AMD) or asks `nvidia-smi`; Intel graphics have neither, so
  no GPU figure is shown. Windows reads the "GPU Engine" performance counters.
- **Linux packages.** `.deb` and `.rpm` only. An AppImage is unmounted when the app exits,
  which would take the daemon's own program away while sessions still run.

## Gemini CLI (`gemini`)

Google moved free and AI Pro/Ultra use to Antigravity CLI on 2026-06-18 (see **Differs** above);
Gemini CLI stays for Code Assist licences and `GEMINI_API_KEY`.

- Termlab picks the session id: `--session-id <uuid>`, resumed with `--resume <uuid>`.
- Presets: `--approval-mode default | auto_edit | yolo`. First message: `--prompt-interactive`
  (`-p` would exit after answering).
- Sessions: `~/.gemini/tmp/<slug>/chats/session-<UTC start>-<first 8 of id>.jsonl`, with the
  project's path in `tmp/<slug>/.project_root`. Line 1 is a header (`sessionId`, `startTime`,
  `lastUpdated`), then messages (`type`, `content: [{text}]`) and `{"$set": …}` patches. The
  first user message is Gemini's own `<session_context>`, so the title is the first real
  prompt (or a `summary` patch); a chat with no prompt yet (sign-in only) isn't listed.
- Approval dialogs say `Allow execution of …?`, `Apply this change?`, and the status line
  `Waiting for user confirmation...`.

## Other agents (not installed on the development Mac)

Flags were checked against each CLI's real `--help` (installed into a scratch folder, never
signed in) or, for Aider, its source. What doesn't fit Termlab's three presets:

| Agent | Ask first | Auto-edit | Full auto | First message | Resume |
|---|---|---|---|---|---|
| Copilot CLI | default | `--allow-tool write` | `--allow-all` | `--interactive` | `--session-id` / `--resume=<id>` |
| Grok Build | `--permission-mode default` | `--permission-mode acceptEdits` | `--always-approve` | positional | `--session-id` / `--resume <id>`; fork with `--fork-session` |
| Amp | none: it never asks | none | default (the only one offered) | stdin only (none) | not yet (threads are on Amp's service) |
| Qwen Code | `--approval-mode default` | `auto-edit` (hyphen) | `yolo` | `--prompt-interactive` | not yet |
| Droid | default | `--auto low` | `--auto high` | positional | not yet; no interactive model flag |
| Goose | `GOOSE_MODE=approve` | `smart_approve` (risk-based) | `auto` (its default) | `goose run -t … -s` | not yet; model set in `goose configure` |
| Crush | default | config rule only (not offered) | `-y` | none | not yet; no interactive model flag |
| Aider | none: always asks for shell | default (the only one offered) | none (`--yes-always` declines shell) | none (`--message` exits) | none |

Termlab refuses to start an agent with a preset it can't honour, or with a first message it
would drop; the dialogs grey those out, and hand-offs skip agents without a first message.
Crush runs one background server per folder, so two Crush sessions in one folder share a
workspace. Copilot, Grok Build and Droid update themselves.

**Grok Build** took the place of the Cursor CLI (`cursor-agent`) on 2026-12-29, after Cursor
was renamed: the "unified" build (version 2.x, `https://x.ai/cli/unified/install.sh`) is the
Grok terminal interface on Cursor's agent harness. Its installer links `grok`, `agent` and
`cursor-agent` to one program; Termlab runs `grok`. The agent's id went from `cursor` to
`grok`; `cursor` is still read (stored sessions, older Termlabs on the other end of a
server), and written back as `grok`.

- Started bare, the terminal interface is in its **auto** mode (a classifier approves what it
  finds safe), so Ask first has to name `--permission-mode default`.
- `--session-id <uuid>` only makes a new session (it fails for an id in use), so Termlab
  passes its own session id, as for Claude Code. With `--resume <id> --fork-session` it names
  the copy.
- The approval prompt lists `Always allow on all sessions` (highlighted first unless
  `[ui] default_selected_permission` says otherwise: Enter on it turns on always-approve),
  `Allow once`, an always-allow for the one command, and `Reject`. Not seen live yet.
- Sessions are in `~/.grok/sessions/<url-encoded folder>/<id>/` (`summary.json` with the
  title and times, `updates.jsonl`). They aren't read yet: no Grok conversations in the Resume
  tab, and no title or usage from its files.
- It has hooks (`~/.grok/hooks/*.json`, Claude Code's events and its `.claude/settings.json`
  files), but none that can be given for one run, so status comes from the screen.

## Installing agents from Settings

Settings › Agents lists the agents that aren't installed, each with its vendor's install
command (`curl … | bash`, `npm install -g …`, `irm … | iex` on Windows) and website.
**Install** runs that command in the user's login shell from the daemon, in the background
(`InstallAgent`; the app polls `AgentInstalls` each second), with `CI=1` and
`NONINTERACTIVE=1` and no stdin: an installer that asks a question fails, and its output says
what to do. Then the agents are detected again. Termlab's PATH is the one captured at start,
so detection also looks in each installer's own folder (`~/.local/bin`, `~/.amp/bin`,
`~/.opencode/bin`, …). If the binary still isn't found, the install shows as failed with a
note to restart Termlab. The install command runs with `pipefail` (in POSIX shells), so a
failed `curl` piped into `bash` fails the install instead of running an empty script.

### Updating and uninstalling

Installed agents get **Update** and **Uninstall** there too (`UpgradeAgent`,
`UninstallAgent`, same background runner and progress). Both follow how the copy Termlab runs
was installed, traced from its path (`install::Origin`):

| Copy | Update | Uninstall |
| --- | --- | --- |
| npm (`…/lib/node_modules/<pkg>`) | `npm install --global --prefix <its prefix> <pkg>@latest` | `npm uninstall --global --prefix <its prefix> <pkg>` |
| Homebrew (`Cellar/`, `Caskroom/`) | `brew upgrade [--cask] <name>` | `brew uninstall [--cask] <name>` |
| uv (`…uv…/tools/<name>/`) | `uv tool upgrade <name>` | `uv tool uninstall <name>` |
| pipx (`…pipx…/venvs/<name>/`) | `pipx upgrade <name>` | `pipx uninstall <name>` |
| A file in the home folder (vendor script) | the agent's own updater (`claude update`, `opencode upgrade`, `goose update`, `agy update`, `amp update`, `grok update`), else the install command again | `rm` the file (and the file a link points to); a link into `~/.local/share/<binary>/` removes that folder (Claude Code's `versions`) |
| Anything else (outside home) | not offered | not offered |

The prefix matters: a machine can have several npm prefixes (Flock's, `~/.local`), and plain
`npm -g` only reaches the current one. Uninstall is refused while a session runs the agent (it
couldn't be resumed), and never touches the agent's settings or history.

**Whether an update is out** (`CheckAgentUpdates`) is asked online when Settings › Agents
opens, at most every six hours (Check again forces it), with `curl` (8 s limit) and only the
package name sent: npm's registry (`/latest`; also for Claude Code, whose native builds share
the npm version), PyPI (Vibe, Aider) or GitHub releases (Goose). A Homebrew copy is compared
with `brew info` instead, since npm can be ahead of the formula. Grok Build and Antigravity
publish nowhere Termlab asks: no "Update to …" for them, but Update in their panel runs
their updater. If an update succeeds and the version is still behind (an updater on a slower
channel than the registry), that version isn't offered again.

Aider was removed on 2026-11-13 at the user's request and added back on 2026-11-30 with this
list.

## Environment

- Termlab passes the user's environment through and never sets API-key variables.
- A Finder-launched app has a bare `PATH`, so `termlabd` reads the login shell's environment
  once at startup (`$SHELL -l -i -c 'env -0'`, 8 s timeout, falling back to its own environment).
- **Added:**
  - `TERM=xterm-256color`
  - `COLORTERM=truecolor` if unset
  - `LANG=en_US.UTF-8` if no locale is set
  - `TERMLAB_SESSION_ID` and `TERMLAB_HOOK_SOCKET`
- **Removed:**
  - `TERM_PROGRAM*` and `*_SESSION_ID` variables from the terminal Termlab was started from
  - inherited agent-session markers (see Claude Code above)

## Side effects of the live tests

Answering the trust dialogs in the probe's scratch folders made the agents record those folders
as trusted in their own files (Claude Code in `~/.claude.json`, Codex in
`~/.codex/config.toml`). The agents wrote those entries, not Termlab, and the folders
have since been deleted. They are harmless, and Termlab doesn't edit those files.
