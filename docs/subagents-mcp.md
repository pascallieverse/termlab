# Sub-agents through MCP

Termlab's background service doubles as an MCP server. An agent that speaks MCP (Claude Code,
Codex, Gemini CLI, OpenCode, …) can use it to start other agents in Termlab, give them work and
manage them as its sub-agents. For example, Claude Code can hand one part of a task to OpenCode on
a cheap model and another to Codex, wait for both and review what they did.

Every sub-agent is an ordinary Termlab session: it runs the agent's real CLI in a terminal you can
watch in the app, take over, or stop. When the agent that starts it runs in Termlab too, the
sub-agent is listed under that agent's session in the sidebar.

## Setting it up

**Settings › Sub-agents** adds the server to Claude Code, Codex and Gemini CLI with their own
commands (user-wide, for every project), and removes it again. By hand:

```sh
claude mcp add --scope user termlab -- /Applications/Termlab.app/Contents/MacOS/termlabd mcp
codex mcp add termlab -- /Applications/Termlab.app/Contents/MacOS/termlabd mcp
gemini mcp add --scope user termlab /Applications/Termlab.app/Contents/MacOS/termlabd mcp
```

For OpenCode, add it to `opencode.json`:

```json
"mcp": { "termlab": { "type": "local", "command": ["/Applications/Termlab.app/Contents/MacOS/termlabd", "mcp"] } }
```

On Linux the program is `/usr/bin/termlabd`, and on Windows `termlabd.exe` in Termlab's install
folder. Settings shows the exact command for this computer.

The server is `termlabd mcp`, speaking MCP over stdin and stdout. It talks to Termlab's background
service and starts it if it isn't running, so the app doesn't need to be open. Sub-agents run in
the folder the calling agent runs in, unless it passes another one (which is then added to
Termlab as a project).

## Tools

| Tool | What it does |
|---|---|
| `list_agents` | The installed agents, with suggested models, the permission modes each accepts, and whether it can resume or fork. |
| `start_agent` | Starts an agent on a task: `agent`, `prompt`, and optionally `model`, `permission`, `cwd`, `title`, `resume_agent_session_id`, `fork_agent_session_id`, `notify`, `wait`. |
| `send_message` | Types a follow-up (or one of the agent's own slash commands) and submits it. |
| `wait_for` | Waits until sessions finish their turn, need an answer, or exit (`until`: `all` or `any`), and returns their output. |
| `read_output` | A session's status and terminal output as text; for Claude Code and Codex also their last reply in full. |
| `get_session` | Status, model, permission mode, context and tokens, branch, changed files, the agent's own sub-agents, and the resume command. |
| `list_sessions` | The sessions this agent started (`mine`), those in its project, or all. |
| `answer_approval` | Answers a permission prompt: `allow_once`, `allow_always` or `deny`. |
| `send_keys` | Presses keys in the terminal (`enter`, `escape`, `down`, `ctrl-c`, `text:…`) for menus and questions. |
| `restart_session` | Restarts a session on its conversation, optionally with another `model` or `permission` mode, and an optional prompt. |
| `hand_off` | Starts another agent (or model) on a session's task, briefed on how far it got. |
| `fork_session` | Branches a new session from a session's conversation. |
| `stop_session` | Stops a session, and with `remove` removes it from Termlab. |
| `get_diff` | The git diff of the session's folder since it started. |
| `update_session` | Renames a session or puts it on hold. |
| `broadcast` | Sends one message to every running sub-agent (`scope: mine`) or every session in the project (`scope: project`). |
| `stop_idle` | Stops the idle sessions in the same scopes. |
| `read_transcript` | A Claude Code or Codex session's whole conversation (prompts, messages, tool calls), or with `subagent` what one of its own sub-agents did. |
| `plan_usage` | Each agent's subscription limits: how much is used and when it resets (`refresh` asks again). |
| `find_conversations` | Past conversations the agents recorded, with the id `start_agent` resumes or forks. |
| `preview_command` | The command line `start_agent` would run, without starting it. |
| `add_project` | Adds a folder to Termlab as a project. |
| `list_projects` | Termlab's projects, with their session counts. |
| `remove_project` | Removes a project from Termlab with its sessions (not the folder on disk); `stop_sessions` stops its running sessions first. |

Permission modes are Termlab's: `ask_first` (asks before edits and commands), `auto_edit` (edits
files, asks before commands) and `full_auto` (never asks; "auto mode", "yolo" and "bypass" mean
the same). Without one, a sub-agent starts in `auto_edit` where the agent has it, so commands wait
for the calling agent to answer with `answer_approval`.

Long waits send MCP progress notifications every 10 seconds and give up after `timeout_seconds`
(default 300, at most 3600), returning the sessions as they are; call `wait_for` again to keep
waiting.

How finished is decided: Claude Code and Codex report it through hooks. For the others it is read
from the screen: an agent that has stayed quiet for 4 seconds is done with its turn, and a
permission prompt on screen means it needs an answer.
