//! `termlabd mcp`: an MCP server (JSON-RPC 2.0 over stdio) that lets an agent such as Claude
//! Code start other agents in Termlab (OpenCode, Codex, Gemini CLI, another Claude, …) and
//! manage them as its sub-agents: give them a task, wait for them, read what they did, answer
//! their permission prompts, switch their model or permission mode, and stop them.
//!
//! It is a client of `termlabd` like the app (and starts it when it isn't running), so every
//! sub-agent is an ordinary Termlab session: it shows in the app with its live terminal, and
//! the user can watch it or take over. When the calling agent itself runs in Termlab
//! (`TERMLAB_SESSION_ID` is set), the sessions it starts are recorded as its sub-agents.
//!
//! Register it with Claude Code: `claude mcp add --scope user termlab -- <path to termlabd> mcp`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use termlab_core::adapter::AgentInfo;
use termlab_core::ipc::{Client, DaemonInfo, PROTOCOL_VERSION, Request};
use termlab_core::model::PlanUsage;
use termlab_core::model::{
    AgentId, ApprovalChoice, Folder, FolderId, PermissionPreset, SessionId, SessionStatus,
    SessionView, TermSize,
};
use termlab_core::service::StartMode;
use termlab_core::transcript::{TimelineEntry, TimelineKind};
use termlab_core::{DataDirs, LaunchOptions, OutputText, StartRequest};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;
use tokio::time::Instant;

/// MCP revisions this server speaks; the newest is offered when the client asks for another.
const MCP_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/// The terminal size sub-agents start at (the app resizes them when shown).
const SUBAGENT_SIZE: TermSize = TermSize {
    cols: 120,
    rows: 40,
};
const POLL: Duration = Duration::from_millis(500);
/// How often a long wait reports progress (which also keeps clients from timing out).
const PROGRESS_EVERY: Duration = Duration::from_secs(10);
const DEFAULT_WAIT_SECS: u64 = 300;
const MAX_WAIT_SECS: u64 = 3600;
/// After a message, an agent that hasn't started working within this long is taken to have
/// finished already (or ignored it), so a wait doesn't hang on it.
const MESSAGE_GRACE: Duration = Duration::from_secs(10);
/// The same for a freshly started agent, which first has to load.
const START_GRACE: Duration = Duration::from_secs(45);
/// How long an agent must stay idle to count as finished: status from hooks is exact,
/// status read from the screen can dip to idle while the agent pauses.
const SETTLE_HOOKS: Duration = Duration::from_millis(1500);
const SETTLE_SCREEN: Duration = Duration::from_secs(4);
/// How long to wait for an agent to be ready for its first message.
const READY_TIMEOUT: Duration = Duration::from_secs(90);
/// How long a loaded agent must be idle before it's sent its first message.
const READY_IDLE: Duration = Duration::from_secs(2);
/// How long a message has to show any effect before it's taken as lost.
const ARRIVAL_CHECK: Duration = Duration::from_secs(4);
const DEFAULT_LINES: usize = 60;
const MAX_LINES: usize = 2000;
const MAX_DIFF_CHARS: usize = 100_000;
const DEFAULT_TRANSCRIPT_CHARS: usize = 30_000;
const MAX_TRANSCRIPT_CHARS: usize = 200_000;

const INSTRUCTIONS: &str = "Termlab runs coding agents (Claude Code, Codex, OpenCode, Gemini CLI, \
Copilot, Grok Build, Amp, Qwen, Goose, Crush, Aider, …) in real terminals that the user can watch and \
take over in the Termlab app. Use these tools to delegate work to them as sub-agents: \
list_agents shows which are installed with their models and permission modes; start_agent starts \
one on a task (in this project unless you pass cwd); wait_for waits until sub-agents finish their \
turn or need an approval; read_output shows what one did; send_message gives it a follow-up; \
answer_approval answers its permission prompts; restart_session switches its model or permission \
mode; stop_session stops it; plan_usage shows which agents' subscription limits have room left; \
read_transcript shows a Claude Code or Codex session's whole conversation. To run several in parallel, start them all, then wait_for with \
until=\"any\" or \"all\". Permission modes: ask_first (asks before edits and commands), auto_edit \
(edits files, asks before commands), full_auto (never asks: also called auto mode, yolo or bypass \
permissions). Sessions keep running after this conversation ends unless you stop them.";

pub fn run(dirs: DataDirs) -> anyhow::Result<()> {
    // stdout carries the protocol: logs go to stderr, which MCP clients keep.
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("TERMLAB_MCP_LOG")
                .unwrap_or_else(|_| "warn".into()),
        )
        .with_ansi(false)
        .with_writer(std::io::stderr)
        .init();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    rt.block_on(serve(dirs))
}

type Out = mpsc::UnboundedSender<Value>;

async fn serve(dirs: DataDirs) -> anyhow::Result<()> {
    let (out, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(msg) = out_rx.recv().await {
            let mut line = serde_json::to_vec(&msg).unwrap_or_default();
            line.push(b'\n');
            if stdout.write_all(&line).await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });

    let state = Arc::new(State::new(dirs));
    let calls: Arc<Mutex<HashMap<String, AbortHandle>>> = Arc::default();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(e) => {
                let _ = out.send(rpc_error(Value::Null, -32700, &format!("parse error: {e}")));
                continue;
            }
        };
        let method = msg.get("method").and_then(Value::as_str).map(str::to_owned);
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        match (method, msg.get("id").cloned()) {
            (Some(method), Some(id)) => {
                let key = id.to_string();
                let (state, out2, calls2, key2) =
                    (state.clone(), out.clone(), calls.clone(), key.clone());
                let task = tokio::spawn(async move {
                    let progress = Progress::new(&params, out2.clone());
                    let reply = match handle(&state, &method, params, &progress).await {
                        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                        Err((code, message)) => rpc_error(id, code, &message),
                    };
                    let _ = out2.send(reply);
                    calls2.lock().expect("calls lock").remove(&key2);
                });
                calls
                    .lock()
                    .expect("calls lock")
                    .insert(key, task.abort_handle());
            }
            (Some(method), None) => {
                // A cancelled call gets no reply.
                if method == "notifications/cancelled"
                    && let Some(id) = params.get("requestId")
                    && let Some(task) = calls.lock().expect("calls lock").remove(&id.to_string())
                {
                    task.abort();
                }
            }
            // Replies to requests: this server sends none.
            (None, _) => {}
        }
    }
    // The client closed stdin: it's done with this server.
    for (_, task) in calls.lock().expect("calls lock").drain() {
        task.abort();
    }
    drop(out);
    let _ = tokio::time::timeout(Duration::from_secs(1), writer).await;
    Ok(())
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// Progress notifications for a call whose request asked for them.
struct Progress {
    token: Option<Value>,
    out: Out,
    count: AtomicU64,
}

impl Progress {
    fn new(params: &Value, out: Out) -> Self {
        Self {
            token: params.pointer("/_meta/progressToken").cloned(),
            out,
            count: AtomicU64::new(0),
        }
    }

    fn report(&self, message: &str) {
        let Some(token) = &self.token else { return };
        let n = self.count.fetch_add(1, Ordering::Relaxed) + 1;
        let _ = self.out.send(json!({
            "jsonrpc": "2.0",
            "method": "notifications/progress",
            "params": { "progressToken": token, "progress": n, "message": message },
        }));
    }
}

async fn handle(
    state: &Arc<State>,
    method: &str,
    params: Value,
    progress: &Progress,
) -> Result<Value, (i64, String)> {
    match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str);
            let version = asked
                .filter(|v| MCP_VERSIONS.contains(v))
                .unwrap_or(MCP_VERSIONS[0]);
            Ok(json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": {
                    "name": "termlab",
                    "title": "Termlab",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "instructions": INSTRUCTIONS,
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .ok_or((-32602, "missing tool name".to_string()))?;
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let result = state.call_tool(name, &args, progress).await;
            Ok(match result {
                Ok(v) => json!({
                    "content": [{ "type": "text", "text": pretty(&v) }],
                    "isError": false,
                }),
                Err(e) => json!({
                    "content": [{ "type": "text", "text": e }],
                    "isError": true,
                }),
            })
        }
        "resources/list" => Ok(json!({ "resources": [] })),
        "prompts/list" => Ok(json!({ "prompts": [] })),
        other => Err((-32601, format!("method not found: {other}"))),
    }
}

fn pretty(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        v => serde_json::to_string_pretty(v).unwrap_or_default(),
    }
}

// ---- tool definitions ---------------------------------------------------------------

fn tools() -> Value {
    let session = json!({
        "type": "string",
        "description": "The session's id (from start_agent or list_sessions); the first 8 characters are enough.",
    });
    let permission = json!({
        "type": "string",
        "enum": ["ask_first", "auto_edit", "full_auto"],
        "description": "ask_first: asks before edits and commands. auto_edit: edits files, asks before commands. full_auto (auto mode, yolo, bypass permissions): never asks. Each agent supports some of these (see list_agents).",
    });
    let model = json!({
        "type": "string",
        "description": "The model, as the agent's own --model flag takes it (list_agents suggests some: e.g. opus/sonnet/haiku for Claude, provider/model for OpenCode). Leave out for the agent's default.",
    });
    let wait = json!({
        "type": "boolean",
        "description": "Wait until it finishes its turn, needs an approval or exits, and return its output. Default false: use wait_for later.",
    });
    let timeout = json!({
        "type": "integer",
        "minimum": 1,
        "maximum": MAX_WAIT_SECS,
        "description": "The longest to wait, in seconds (default 300). On timeout the sessions are returned as they are.",
    });
    let lines = json!({
        "type": "integer",
        "minimum": 1,
        "maximum": MAX_LINES,
        "description": "How many of the last lines of terminal output to return (default 60).",
    });
    let scope = json!({
        "type": "string",
        "enum": ["mine", "project"],
        "description": "mine (default): the sub-agents you started. project: every session in the project, the user's own included. Your own session is always left out.",
    });
    let project = json!({
        "type": "string",
        "description": "The project's id (from list_projects), folder path, or name. Default: the project this server runs in.",
    });
    let mut list = json!([
        {
            "name": "list_agents",
            "title": "List agents",
            "description": "The coding agents installed on this computer that start_agent can run, with the models they suggest, the permission modes they accept, and whether they can resume or fork a conversation.",
            "inputSchema": { "type": "object", "properties": {
                "include_missing": { "type": "boolean", "description": "Also list agents that aren't installed." },
            }},
            "annotations": { "readOnlyHint": true, "openWorldHint": false },
        },
        {
            "name": "start_agent",
            "title": "Start a sub-agent",
            "description": "Starts a coding agent (e.g. opencode, codex, gemini, claude) in a new Termlab session on a task, as your sub-agent. It runs in its own terminal, which the user can watch in Termlab. Returns its session id at once (or, with wait, when it has finished its turn). The agent works in the same folder as you unless you pass cwd, so give parallel agents separate parts of the work.",
            "inputSchema": { "type": "object", "required": ["agent"], "properties": {
                "agent": { "type": "string", "description": "Which agent: claude, codex, opencode, gemini, copilot, grok, amp, qwen, droid, goose, crush, aider, vibe, antigravity, or shell (a plain terminal)." },
                "prompt": { "type": "string", "description": "The task. Be complete: the agent knows nothing of your conversation." },
                "cwd": { "type": "string", "description": "The project folder to run in (default: the folder this server runs in, normally your project)." },
                "model": model,
                "permission": permission,
                "title": { "type": "string", "description": "A name for the session in Termlab (default: the prompt's first line)." },
                "resume_agent_session_id": { "type": "string", "description": "Continue one of the agent's earlier conversations (its own session id) instead of starting a new one." },
                "fork_agent_session_id": { "type": "string", "description": "Start a new conversation branching from one of the agent's earlier ones." },
                "notify": { "type": "boolean", "description": "Let Termlab notify the user when this session needs them (default false: you manage it)." },
                "wait": wait,
                "timeout_seconds": timeout,
                "lines": lines,
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true },
        },
        {
            "name": "send_message",
            "title": "Message a sub-agent",
            "description": "Types a message into an agent's input and submits it, e.g. a follow-up task, an answer to its question, or a slash command of its own (like /model or /compact).",
            "inputSchema": { "type": "object", "required": ["session", "text"], "properties": {
                "session": session,
                "text": { "type": "string" },
                "wait": wait,
                "timeout_seconds": timeout,
                "lines": lines,
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true },
        },
        {
            "name": "wait_for",
            "title": "Wait for sub-agents",
            "description": "Waits until sessions finish their turn (idle), need you (a permission prompt or question), or exit, then returns their status and recent output. With until=\"any\" it returns as soon as one of them does. Without sessions it waits for all running sessions you started.",
            "inputSchema": { "type": "object", "properties": {
                "sessions": { "type": "array", "items": { "type": "string" }, "description": "Session ids (default: the running sessions you started)." },
                "until": { "type": "string", "enum": ["all", "any"], "description": "Default all." },
                "timeout_seconds": timeout,
                "lines": lines,
            }},
            "annotations": { "readOnlyHint": true, "openWorldHint": false },
        },
        {
            "name": "read_output",
            "title": "Read a sub-agent's output",
            "description": "A session's status and its terminal output as plain text: the screen, and for agents that print inline, earlier lines that scrolled off. For Claude Code and Codex also their last reply in full.",
            "inputSchema": { "type": "object", "required": ["session"], "properties": {
                "session": session,
                "lines": lines,
            }},
            "annotations": { "readOnlyHint": true, "openWorldHint": false },
        },
        {
            "name": "get_session",
            "title": "Session details",
            "description": "Everything about one session: status, agent, model, permission mode, the pending approval, context use and tokens, git branch, the files changed since it started, its sub-agents, and the command that resumes it.",
            "inputSchema": { "type": "object", "required": ["session"], "properties": { "session": session }},
            "annotations": { "readOnlyHint": true, "openWorldHint": false },
        },
        {
            "name": "list_sessions",
            "title": "List sessions",
            "description": "Termlab's sessions with their status: the ones you started (default), the ones in this project, or all.",
            "inputSchema": { "type": "object", "properties": {
                "scope": { "type": "string", "enum": ["mine", "project", "all"], "description": "Default mine." },
                "running_only": { "type": "boolean", "description": "Only sessions whose process is running." },
            }},
            "annotations": { "readOnlyHint": true, "openWorldHint": false },
        },
        {
            "name": "answer_approval",
            "title": "Answer a permission prompt",
            "description": "Answers the permission prompt a session shows (status needs_you): allow_once, allow_always (don't ask again for this kind of action) or deny. For a question of the agent's own, use send_message or send_keys instead.",
            "inputSchema": { "type": "object", "required": ["session", "choice"], "properties": {
                "session": session,
                "choice": { "type": "string", "enum": ["allow_once", "allow_always", "deny"] },
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true },
        },
        {
            "name": "send_keys",
            "title": "Press keys in a terminal",
            "description": "Sends keystrokes to a session's terminal, for menus, pickers and questions: names like enter, escape, tab, shift-tab, up, down, left, right, backspace, space, ctrl-c, or text:<characters> to type text without submitting it.",
            "inputSchema": { "type": "object", "required": ["session", "keys"], "properties": {
                "session": session,
                "keys": { "type": "array", "items": { "type": "string" }, "description": "In order, e.g. [\"down\", \"down\", \"enter\"] or [\"escape\"]." },
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true },
        },
        {
            "name": "restart_session",
            "title": "Restart, or switch model or permission mode",
            "description": "Restarts a session on the same conversation, running or finished, optionally with another model or permission mode (e.g. to switch an agent to full_auto or to a stronger model). The agent must be able to resume its conversations.",
            "inputSchema": { "type": "object", "required": ["session"], "properties": {
                "session": session,
                "model": { "type": "string", "description": "The model from now on; an empty string goes back to the agent's default." },
                "permission": permission,
                "prompt": { "type": "string", "description": "A message to send once it's ready again." },
                "wait": wait,
                "timeout_seconds": timeout,
                "lines": lines,
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true },
        },
        {
            "name": "hand_off",
            "title": "Hand off to another agent",
            "description": "Starts another agent (or model) on a session's task in the same folder, briefed with its goal, how far it got and the files it changed. The original session keeps running unless you stop it.",
            "inputSchema": { "type": "object", "required": ["session", "agent"], "properties": {
                "session": session,
                "agent": { "type": "string", "description": "The agent to take over (see list_agents)." },
                "model": model,
                "permission": permission,
                "wait": wait,
                "timeout_seconds": timeout,
                "lines": lines,
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true },
        },
        {
            "name": "fork_session",
            "title": "Fork a session",
            "description": "Starts a new session that branches from a session's conversation (agents that can fork: see list_agents), optionally with a new prompt, to try something else without disturbing the original.",
            "inputSchema": { "type": "object", "required": ["session"], "properties": {
                "session": session,
                "prompt": { "type": "string" },
                "wait": wait,
                "timeout_seconds": timeout,
                "lines": lines,
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true },
        },
        {
            "name": "stop_session",
            "title": "Stop a sub-agent",
            "description": "Stops a session's agent. It stays in Termlab (and can be restarted) unless remove is true.",
            "inputSchema": { "type": "object", "required": ["session"], "properties": {
                "session": session,
                "remove": { "type": "boolean", "description": "Also remove it from Termlab, with its saved output." },
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false },
        },
        {
            "name": "get_diff",
            "title": "A session's changes",
            "description": "The git diff of the session's folder since the session started.",
            "inputSchema": { "type": "object", "required": ["session"], "properties": { "session": session }},
            "annotations": { "readOnlyHint": true, "openWorldHint": false },
        },
        {
            "name": "plan_usage",
            "title": "Plan usage",
            "description": "How much of each agent's subscription limits is used (e.g. Claude Code's 5-hour and weekly windows, Codex's), when they reset, and the plan, as the agents last reported them. Use it to pick an agent with room left before delegating.",
            "inputSchema": { "type": "object", "properties": {
                "refresh": { "type": "boolean", "description": "Ask the agents again first (takes a few seconds; each is asked at most every 20 seconds)." },
            }},
            "annotations": { "readOnlyHint": true, "openWorldHint": true },
        },
        {
            "name": "read_transcript",
            "title": "A session's conversation",
            "description": "A Claude Code or Codex session's conversation from the agent's own record: prompts, its messages, tool calls (commands, file edits) and hook events, oldest first. With subagent, what one of the agent's own sub-agents did (ids from get_session). Other agents keep no record Termlab can read: use read_output for them.",
            "inputSchema": { "type": "object", "required": ["session"], "properties": {
                "session": session,
                "subagent": { "type": "string", "description": "The id of one of the agent's own sub-agents (get_session lists them)." },
                "kinds": { "type": "array", "items": { "type": "string", "enum": ["prompt", "message", "tool", "hook"] }, "description": "Only these kinds of entries (default all)." },
                "max_chars": { "type": "integer", "minimum": 1000, "maximum": MAX_TRANSCRIPT_CHARS, "description": "At most this much text (default 30000): the latest entries are kept." },
            }},
            "annotations": { "readOnlyHint": true, "openWorldHint": false },
        },
        {
            "name": "find_conversations",
            "title": "Find past conversations",
            "description": "Past conversations the installed agents recorded (Claude Code, Codex, OpenCode, Gemini, …), newest first, with the agentSessionId that start_agent's resume_agent_session_id or fork_agent_session_id takes. Also says whether Termlab already has a session for it or it's running outside Termlab.",
            "inputSchema": { "type": "object", "properties": {
                "project": project,
                "everywhere": { "type": "boolean", "description": "Search every folder on this computer instead of one project." },
                "agent": { "type": "string", "description": "Only this agent's conversations." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Default 50." },
            }},
            "annotations": { "readOnlyHint": true, "openWorldHint": false },
        },
        {
            "name": "broadcast",
            "title": "Message several sessions",
            "description": "Sends the same message to every running session in scope, as send_message would to each.",
            "inputSchema": { "type": "object", "required": ["text"], "properties": {
                "text": { "type": "string", "description": "The message (or one of the agents' slash commands)." },
                "scope": scope,
                "project": { "type": "string", "description": "With scope project: which project (default: the one this server runs in)." },
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true },
        },
        {
            "name": "stop_idle",
            "title": "Stop idle sessions",
            "description": "Stops the sessions in scope that are running but idle (waiting for a prompt). They stay in Termlab and can be restarted.",
            "inputSchema": { "type": "object", "properties": {
                "scope": scope,
                "project": { "type": "string", "description": "With scope project: which project (default: the one this server runs in)." },
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false },
        },
        {
            "name": "add_project",
            "title": "Add a project",
            "description": "Adds a folder to Termlab as a project (start_agent with cwd also does this). Returns the project, also when it was already added.",
            "inputSchema": { "type": "object", "required": ["path"], "properties": {
                "path": { "type": "string", "description": "The folder, absolute or relative to this server's folder." },
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
        },
        {
            "name": "list_projects",
            "title": "List projects",
            "description": "Termlab's projects (the folders in its sidebar), with how many sessions each has and how many are running. current marks the project this server runs in.",
            "inputSchema": { "type": "object", "properties": {}},
            "annotations": { "readOnlyHint": true, "openWorldHint": false },
        },
        {
            "name": "remove_project",
            "title": "Remove a project",
            "description": "Removes a project from Termlab, with its sessions and their saved output. The folder on disk and the agents' own conversation histories are not touched. Refused while its sessions run, unless stop_sessions is true; never for the project you run in while your own session is in it.",
            "inputSchema": { "type": "object", "required": ["project"], "properties": {
                "project": { "type": "string", "description": "The project's id (from list_projects), its folder path, or its name when only one project has it." },
                "stop_sessions": { "type": "boolean", "description": "Stop its running sessions first." },
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false },
        },
        {
            "name": "update_session",
            "title": "Rename or hold a session",
            "description": "Renames a session in Termlab, or puts it on hold (it keeps running but no longer asks the user for attention) or takes it off hold.",
            "inputSchema": { "type": "object", "required": ["session"], "properties": {
                "session": session,
                "title": { "type": "string" },
                "on_hold": { "type": "boolean" },
            }},
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false },
        },
    ]);
    // preview_command takes start_agent's arguments.
    let tools = list.as_array_mut().expect("tools array");
    let mut start_schema = tools
        .iter()
        .find(|t| t["name"] == "start_agent")
        .map(|t| t["inputSchema"].clone())
        .expect("start_agent schema");
    if let Some(props) = start_schema["properties"].as_object_mut() {
        for key in ["wait", "timeout_seconds", "lines", "notify"] {
            props.remove(key);
        }
    }
    tools.push(json!({
        "name": "preview_command",
        "title": "Preview a start",
        "description": "The command line start_agent would run for these arguments, without starting anything. The project must already be in Termlab.",
        "inputSchema": start_schema,
        "annotations": { "readOnlyHint": true, "openWorldHint": false },
    }));
    list
}

// ---- state and calls ----------------------------------------------------------------

struct State {
    dirs: DataDirs,
    client: tokio::sync::Mutex<Option<Arc<Client>>>,
    /// The daemon's protocol version, once connected.
    protocol: AtomicU64,
    /// The Termlab session the calling agent runs in, if any (checked once connected).
    parent: tokio::sync::OnceCell<Option<SessionId>>,
    /// Sessions started through this server, in order.
    mine: Mutex<Vec<SessionId>>,
    cwd: Option<PathBuf>,
}

type ToolResult = Result<Value, String>;

impl State {
    fn new(dirs: DataDirs) -> Self {
        Self {
            dirs,
            client: tokio::sync::Mutex::new(None),
            protocol: AtomicU64::new(0),
            parent: tokio::sync::OnceCell::new(),
            mine: Mutex::new(Vec::new()),
            cwd: std::env::current_dir().ok(),
        }
    }

    async fn client(&self) -> Result<Arc<Client>, String> {
        let mut guard = self.client.lock().await;
        if let Some(c) = guard.as_ref().filter(|c| !c.is_closed()) {
            return Ok(c.clone());
        }
        let (client, info) = connect_or_start(&self.dirs).await?;
        self.protocol.store(info.protocol.into(), Ordering::Relaxed);
        *guard = Some(client.clone());
        Ok(client)
    }

    /// One request to the daemon; reconnects once when the daemon was restarted.
    async fn call(&self, req: Request) -> Result<Value, String> {
        let client = self.client().await?;
        match client.call(req.clone()).await {
            Err(e) if e.contains("lost connection") => {
                *self.client.lock().await = None;
                self.client().await?.call(req).await
            }
            r => r,
        }
    }

    async fn call_as<T: serde::de::DeserializeOwned>(&self, req: Request) -> Result<T, String> {
        serde_json::from_value(self.call(req).await?).map_err(|e| e.to_string())
    }

    async fn parent(&self) -> Option<SessionId> {
        *self
            .parent
            .get_or_init(|| async {
                let id = std::env::var("TERMLAB_SESSION_ID").ok()?.parse().ok()?;
                // Only a session of this Termlab (not, say, of a development copy).
                self.call(Request::Session { id }).await.ok().map(|_| id)
            })
            .await
    }

    fn remember(&self, id: SessionId) {
        let mut mine = self.mine.lock().expect("mine lock");
        if !mine.contains(&id) {
            mine.push(id);
        }
    }

    fn is_mine(&self, v: &SessionView, parent: Option<SessionId>) -> bool {
        self.mine.lock().expect("mine lock").contains(&v.record.id)
            || (parent.is_some() && v.record.parent == parent)
    }

    async fn call_tool(&self, name: &str, args: &Value, progress: &Progress) -> ToolResult {
        match name {
            "list_agents" => self.list_agents(args).await,
            "start_agent" => self.start_agent(args, progress).await,
            "send_message" => self.send_message(args, progress).await,
            "wait_for" => self.wait_for(args, progress).await,
            "read_output" => self.read_output(args).await,
            "get_session" => self.get_session(args).await,
            "list_sessions" => self.list_sessions(args).await,
            "answer_approval" => self.answer_approval(args).await,
            "send_keys" => self.send_keys(args).await,
            "restart_session" => self.restart_session(args, progress).await,
            "hand_off" => self.hand_off(args, progress).await,
            "fork_session" => self.fork_session(args, progress).await,
            "stop_session" => self.stop_session(args).await,
            "get_diff" => self.get_diff(args).await,
            "update_session" => self.update_session(args).await,
            "list_projects" => self.list_projects().await,
            "plan_usage" => self.plan_usage(args).await,
            "read_transcript" => self.read_transcript(args).await,
            "find_conversations" => self.find_conversations(args).await,
            "broadcast" => self.broadcast(args).await,
            "stop_idle" => self.stop_idle(args).await,
            "add_project" => self.add_project(args).await,
            "preview_command" => self.preview_command(args).await,
            "remove_project" => self.remove_project(args).await,
            other => Err(format!("unknown tool: {other}")),
        }
    }

    // ---- lookups ----------------------------------------------------------------

    async fn agents(&self) -> Result<Vec<AgentInfo>, String> {
        self.call_as(Request::Agents).await
    }

    async fn agent_info(&self, agent: AgentId) -> Result<AgentInfo, String> {
        let info = self
            .agents()
            .await?
            .into_iter()
            .find(|a| a.agent == agent)
            .ok_or_else(|| format!("Termlab doesn't know the agent {agent}"))?;
        if info.installed.is_none() {
            return Err(format!(
                "{} isn't installed on this computer (Termlab › Settings › Agents can install it)",
                info.name
            ));
        }
        Ok(info)
    }

    async fn sessions(&self) -> Result<Vec<SessionView>, String> {
        self.call_as(Request::ListSessions).await
    }

    async fn session(&self, id: SessionId) -> Result<SessionView, String> {
        self.call_as(Request::Session { id }).await
    }

    async fn folders(&self) -> Result<HashMap<FolderId, PathBuf>, String> {
        let folders: Vec<Folder> = self.call_as(Request::ListFolders).await?;
        Ok(folders.into_iter().map(|f| (f.id, f.path)).collect())
    }

    /// A session id, or the unique session whose id starts with `text`.
    async fn resolve(&self, text: &str) -> Result<SessionId, String> {
        let text = text.trim();
        if let Ok(id) = text.parse::<SessionId>() {
            return Ok(id);
        }
        if text.len() < 4 {
            return Err(format!("not a session id: {text:?}"));
        }
        let lower = text.to_lowercase();
        let found: Vec<SessionId> = self
            .sessions()
            .await?
            .into_iter()
            .map(|s| s.record.id)
            .filter(|id| id.to_string().starts_with(&lower))
            .collect();
        match found.as_slice() {
            [id] => Ok(*id),
            [] => Err(format!("no session's id starts with {text}")),
            _ => Err(format!(
                "several sessions' ids start with {text}: give more of it"
            )),
        }
    }

    async fn session_arg(&self, args: &Value) -> Result<SessionId, String> {
        let text = str_arg(args, "session").ok_or("session is required")?;
        self.resolve(text).await
    }

    /// The Termlab project for a folder, added when it isn't one yet.
    async fn folder_for(&self, cwd: Option<&str>) -> Result<FolderId, String> {
        Ok(self.folder_lookup(cwd, true).await?.id)
    }

    /// The Termlab project for a folder (default: this server's), added when `add` is set.
    async fn folder_lookup(&self, cwd: Option<&str>, add: bool) -> Result<Folder, String> {
        let base = self.cwd.clone();
        let path = match cwd.map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) if Path::new(c).is_absolute() => PathBuf::from(c),
            Some(c) => base.ok_or("pass cwd as an absolute path")?.join(c),
            None => base
                .filter(|p| p.parent().is_some())
                .ok_or("this server doesn't run in a project folder: pass cwd")?,
        };
        let path = path
            .canonicalize()
            .map_err(|_| format!("{} isn't a folder", path.display()))?;
        let folders: Vec<Folder> = self.call_as(Request::ListFolders).await?;
        if let Some(f) = folders.into_iter().find(|f| f.path == path) {
            return Ok(f);
        }
        if !add {
            return Err(format!(
                "{} isn't a Termlab project yet: add it with add_project",
                path.display()
            ));
        }
        self.call_as(Request::AddFolder {
            path: path.to_string_lossy().into_owned(),
        })
        .await
    }

    // ---- reading -----------------------------------------------------------------

    async fn summary(&self, v: &SessionView) -> Value {
        let folders = self.folders().await.unwrap_or_default();
        summary(v, &folders)
    }

    /// The last `lines` lines of output as one string.
    async fn output_tail(&self, v: &SessionView, lines: usize) -> String {
        let out: Result<OutputText, String> = if self.protocol.load(Ordering::Relaxed) >= 4 {
            self.call_as(Request::Output {
                id: v.record.id,
                history: lines,
            })
            .await
        } else {
            Err("old service".into())
        };
        let rows = match out {
            Ok(o) => o.history.into_iter().chain(o.screen).collect(),
            // An older background service: the preview is all there is.
            Err(_) => v.preview.clone(),
        };
        tail_text(&rows, lines)
    }

    /// Claude Code's and Codex's last reply after `since`, from their transcripts.
    async fn last_reply(&self, v: &SessionView, since: i64) -> Option<String> {
        if !matches!(v.record.agent, AgentId::Claude | AgentId::Codex) {
            return None;
        }
        let entries: Vec<Value> = self
            .call_as(Request::Timeline { id: v.record.id })
            .await
            .ok()?;
        entries
            .iter()
            .rev()
            .find(|e| {
                e.get("kind").and_then(Value::as_str) == Some("message")
                    && e.get("at").and_then(Value::as_i64).unwrap_or(0) >= since
            })
            .and_then(|e| e.get("text")?.as_str().map(str::to_owned))
    }

    /// A session's summary with its recent output (and last reply, where known).
    async fn report(&self, id: SessionId, lines: usize, since: i64) -> Result<Value, String> {
        let v = self.session(id).await?;
        let mut out = self.summary(&v).await;
        out["output"] = json!(self.output_tail(&v, lines).await);
        if let Some(reply) = self.last_reply(&v, since).await {
            out["lastReply"] = json!(reply);
        }
        Ok(out)
    }

    // ---- waiting ----------------------------------------------------------------

    /// Waits until the sessions settle (see [`Watch`]), or the timeout.
    async fn wait_settled(
        &self,
        watches: Vec<Watch>,
        any: bool,
        timeout: Duration,
        progress: &Progress,
    ) -> Result<(Vec<(SessionView, bool)>, bool), String> {
        let hooks: Vec<AgentId> = self
            .agents()
            .await?
            .into_iter()
            .filter(|a| a.hooks)
            .map(|a| a.agent)
            .collect();
        let mut watches = watches;
        let start = Instant::now();
        let mut last_progress = start;
        loop {
            let mut views = Vec::with_capacity(watches.len());
            for w in &mut watches {
                let v = self.session(w.id).await?;
                let settle = if hooks.contains(&v.record.agent) {
                    SETTLE_HOOKS
                } else {
                    SETTLE_SCREEN
                };
                let done = w.observe(&v, settle);
                views.push((v, done));
            }
            let settled = views.iter().filter(|(_, d)| *d).count();
            if (any && settled > 0) || settled == views.len() {
                return Ok((views, false));
            }
            if start.elapsed() >= timeout {
                return Ok((views, true));
            }
            if last_progress.elapsed() >= PROGRESS_EVERY {
                last_progress = Instant::now();
                let busy: Vec<String> = views
                    .iter()
                    .filter(|(_, d)| !d)
                    .map(|(v, _)| format!("{} ({})", v.record.title, v.record.agent))
                    .collect();
                progress.report(&format!(
                    "{}s: waiting for {}",
                    start.elapsed().as_secs(),
                    busy.join(", ")
                ));
            }
            tokio::time::sleep(POLL).await;
        }
    }

    /// Waits for the sessions as the call's arguments say, and reports on them.
    async fn wait_and_report(
        &self,
        watches: Vec<Watch>,
        args: &Value,
        any: bool,
        progress: &Progress,
    ) -> ToolResult {
        let since = watches.iter().map(|w| w.since_ms).min().unwrap_or_default();
        let (views, timed_out) = self
            .wait_settled(watches, any, timeout_arg(args), progress)
            .await?;
        let lines = lines_arg(args);
        let mut sessions = Vec::new();
        for (v, settled) in &views {
            let mut r = self.report(v.record.id, lines, since).await?;
            r["settled"] = json!(settled);
            sessions.push(r);
        }
        let mut out = json!({ "sessions": sessions });
        if timed_out {
            out["timedOut"] = json!(true);
            out["note"] = json!("Still working: call wait_for again to keep waiting.");
        }
        Ok(out)
    }

    /// The session's visible screen, or `None` when the service can't say.
    async fn screen(&self, id: SessionId) -> Option<Vec<String>> {
        if self.protocol.load(Ordering::Relaxed) < 4 {
            return None;
        }
        self.call_as::<OutputText>(Request::Output { id, history: 0 })
            .await
            .ok()
            .map(|o| o.screen)
    }

    /// Sends a first message once the agent is ready for it: loaded (something other than
    /// `stale`, the screen a restarted session still shows from before, and not blank) and
    /// idle for a moment. Then checks that it arrived, and sends it again if nothing at all
    /// happened (typed while the agent wasn't reading its input yet).
    async fn send_when_ready(
        &self,
        id: SessionId,
        text: &str,
        stale: Option<Vec<String>>,
    ) -> Result<(), String> {
        let start = Instant::now();
        let mut idle_since: Option<Instant> = None;
        loop {
            let v = self.session(id).await?;
            if !v.live {
                return Err(format!(
                    "the session ended before it could be sent the message ({})",
                    v.record.status
                ));
            }
            match v.record.status {
                SessionStatus::Idle => {
                    let screen = self.screen(id).await;
                    let loaded = screen.as_ref().is_none_or(|s| {
                        s.iter().any(|r| !r.trim().is_empty()) && Some(s) != stale.as_ref()
                    });
                    if !loaded {
                        idle_since = None;
                    } else if idle_since.get_or_insert_with(Instant::now).elapsed() >= READY_IDLE {
                        break;
                    }
                }
                SessionStatus::NeedsYou => {
                    let q = v
                        .approval
                        .as_ref()
                        .map(|a| a.question.clone())
                        .unwrap_or_else(|| "a prompt on its screen".into());
                    return Err(format!(
                        "it's waiting for an answer first ({q}): see read_output, answer with answer_approval or send_keys, then use send_message"
                    ));
                }
                _ => idle_since = None,
            }
            if start.elapsed() > READY_TIMEOUT {
                break;
            }
            tokio::time::sleep(POLL).await;
        }
        for _attempt in 0..3 {
            let before = self.screen(id).await;
            self.call(Request::SendMessage {
                id,
                text: text.to_string(),
            })
            .await?;
            if before.is_none() || self.arrived(id, before.as_deref()).await? {
                return Ok(());
            }
            tracing::info!(session = %id, "message didn't arrive; sending it again");
        }
        Err("the agent didn't take the message: see read_output, then try send_message".into())
    }

    /// Whether a message reached the agent: it started working or its screen changed.
    async fn arrived(&self, id: SessionId, before: Option<&[String]>) -> Result<bool, String> {
        let start = Instant::now();
        while start.elapsed() < ARRIVAL_CHECK {
            tokio::time::sleep(POLL).await;
            let v = self.session(id).await?;
            if !v.live || v.record.status != SessionStatus::Idle {
                return Ok(true);
            }
            if self.screen(id).await.as_deref() != before {
                return Ok(true);
            }
        }
        Ok(false)
    }

    // ---- tools ------------------------------------------------------------------

    async fn list_agents(&self, args: &Value) -> ToolResult {
        let all = bool_arg(args, "include_missing").unwrap_or(false);
        let agents: Vec<Value> = self
            .agents()
            .await?
            .into_iter()
            .filter(|a| all || a.installed.is_some())
            .map(|a| {
                json!({
                    "agent": a.agent,
                    "name": a.name,
                    "installed": a.installed.is_some(),
                    "version": a.installed.as_ref().and_then(|i| i.version.clone()),
                    "modelChoice": a.model_flag,
                    "suggestedModels": a.model_suggestions,
                    "permissions": a.permissions,
                    "defaultPermission": default_permission(&a.permissions),
                    "startsWithPrompt": a.initial_prompt,
                    "canResume": a.can_resume,
                    "canFork": a.can_fork,
                    "status": if a.hooks { "exact (hooks)" } else { "read from the screen" },
                })
            })
            .collect();
        Ok(json!({ "agents": agents }))
    }

    async fn start_agent(&self, args: &Value, progress: &Progress) -> ToolResult {
        let (request, later) = self.start_request(args, true).await?;
        let id = SessionId::new();
        let since = termlab_core::model::now_ms();
        let _: SessionView = self
            .call_as(Request::StartSession {
                request,
                id: Some(id),
            })
            .await?;
        self.remember(id);
        let mut fresh = START_GRACE;
        if let Some(text) = &later {
            self.send_when_ready(id, text, None).await?;
            fresh = MESSAGE_GRACE;
        }
        self.after_start(id, since, fresh, args, progress).await
    }

    /// start_agent's arguments as a start request, plus the prompt to type in once the agent
    /// is ready (for agents that can't start with one).
    async fn start_request(
        &self,
        args: &Value,
        add_folder: bool,
    ) -> Result<(StartRequest, Option<String>), String> {
        let agent = parse_agent(str_arg(args, "agent").ok_or("agent is required")?)?;
        let info = self.agent_info(agent).await?;
        let permission = match str_arg(args, "permission") {
            Some(p) => parse_permission(p)?,
            None => default_permission(&info.permissions),
        };
        check_permission(&info, permission)?;
        let model = str_arg(args, "model")
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(str::to_owned);
        if model.is_some() && !info.model_flag {
            return Err(format!("{} doesn't take a model choice", info.name));
        }
        let prompt = str_arg(args, "prompt")
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(str::to_owned);
        let mode = match (
            str_arg(args, "resume_agent_session_id"),
            str_arg(args, "fork_agent_session_id"),
        ) {
            (Some(_), Some(_)) => return Err("give resume or fork, not both".into()),
            (Some(r), None) => StartMode::Resume {
                agent_session_id: r.to_string(),
            },
            (None, Some(f)) => StartMode::Fork {
                agent_session_id: f.to_string(),
            },
            (None, None) => StartMode::New,
        };
        let folder_id = self
            .folder_lookup(str_arg(args, "cwd"), add_folder)
            .await?
            .id;
        // Agents that can't start with a message get it typed in once they're ready.
        // (A terminal's "first message" is a command: typed in too.)
        let at_launch = info.initial_prompt && mode == StartMode::New && agent != AgentId::Shell;
        let (first, later) = if at_launch {
            (prompt, None)
        } else {
            (None, prompt)
        };
        let title = str_arg(args, "title")
            .map(str::to_owned)
            .or_else(|| later.as_deref().map(first_line));
        let request = StartRequest {
            folder_id,
            agent,
            model,
            permission,
            first_message: first,
            size: Some(SUBAGENT_SIZE),
            notify: bool_arg(args, "notify").unwrap_or(false),
            title,
            mode,
            parent: self.parent().await,
        };
        Ok((request, later))
    }

    /// What a call that started or prompted a session returns: at once, or after waiting.
    async fn after_start(
        &self,
        id: SessionId,
        since: i64,
        grace: Duration,
        args: &Value,
        progress: &Progress,
    ) -> ToolResult {
        if bool_arg(args, "wait").unwrap_or(false) {
            let watch = Watch::new(id, since, Some(grace));
            return self
                .wait_and_report(vec![watch], args, false, progress)
                .await;
        }
        let v = self.session(id).await?;
        let mut out = self.summary(&v).await;
        out["note"] =
            json!("Started. Use wait_for to wait for it, read_output to see its terminal.");
        Ok(out)
    }

    async fn send_message(&self, args: &Value, progress: &Progress) -> ToolResult {
        let id = self.session_arg(args).await?;
        let text = str_arg(args, "text").ok_or("text is required")?;
        let since = termlab_core::model::now_ms();
        self.call(Request::SendMessage {
            id,
            text: text.to_string(),
        })
        .await?;
        if bool_arg(args, "wait").unwrap_or(false) {
            let watch = Watch::new(id, since, Some(MESSAGE_GRACE));
            return self
                .wait_and_report(vec![watch], args, false, progress)
                .await;
        }
        let v = self.session(id).await?;
        let mut out = self.summary(&v).await;
        out["note"] = json!("Sent. Use wait_for to wait for its answer.");
        Ok(out)
    }

    async fn wait_for(&self, args: &Value, progress: &Progress) -> ToolResult {
        let mut ids = Vec::new();
        if let Some(list) = args.get("sessions").and_then(Value::as_array) {
            for s in list.iter().filter_map(Value::as_str) {
                ids.push(self.resolve(s).await?);
            }
        }
        if ids.is_empty() {
            let parent = self.parent().await;
            ids = self
                .sessions()
                .await?
                .into_iter()
                .filter(|v| v.live && self.is_mine(v, parent))
                .map(|v| v.record.id)
                .collect();
            if ids.is_empty() {
                return Ok(
                    json!({ "sessions": [], "note": "None of your sub-agents is running." }),
                );
            }
        }
        let any = str_arg(args, "until") == Some("any");
        let now = termlab_core::model::now_ms();
        let watches = ids
            .into_iter()
            .map(|id| Watch::new(id, now, None))
            .collect();
        self.wait_and_report(watches, args, any, progress).await
    }

    async fn read_output(&self, args: &Value) -> ToolResult {
        let id = self.session_arg(args).await?;
        self.report(id, lines_arg(args), 0).await
    }

    async fn get_session(&self, args: &Value) -> ToolResult {
        let id = self.session_arg(args).await?;
        let v = self.session(id).await?;
        let mut out = self.summary(&v).await;
        if let Ok(details) = self.call(Request::Details { id }).await {
            out["details"] = details;
        }
        if let Some(u) = &v.usage {
            out["usage"] = json!(u);
        }
        if !v.subagents.is_empty() {
            out["agentSubagents"] = json!(v.subagents);
        }
        Ok(out)
    }

    async fn list_sessions(&self, args: &Value) -> ToolResult {
        let scope = str_arg(args, "scope").unwrap_or("mine");
        let running_only = bool_arg(args, "running_only").unwrap_or(false);
        let parent = self.parent().await;
        let folder = if scope == "project" {
            Some(self.folder_for(None).await?)
        } else {
            None
        };
        let folders = self.folders().await?;
        let list: Vec<Value> = self
            .sessions()
            .await?
            .into_iter()
            .filter(|v| !running_only || v.live)
            .filter(|v| match scope {
                "all" => true,
                "project" => Some(v.record.folder_id) == folder,
                _ => self.is_mine(v, parent),
            })
            .take(100)
            .map(|v| summary(&v, &folders))
            .collect();
        Ok(json!({ "sessions": list }))
    }

    async fn answer_approval(&self, args: &Value) -> ToolResult {
        let id = self.session_arg(args).await?;
        let choice = match str_arg(args, "choice").unwrap_or("") {
            "allow_once" | "allow" | "yes" => ApprovalChoice::AllowOnce,
            "allow_always" | "always" => ApprovalChoice::AllowAlways,
            "deny" | "no" => ApprovalChoice::Deny,
            other => {
                return Err(format!(
                    "choice must be allow_once, allow_always or deny, not {other:?}"
                ));
            }
        };
        if let Err(e) = self.call(Request::Answer { id, choice }).await {
            // Termlab answers numbered prompts; OpenCode draws a row of buttons instead.
            let keys = self
                .screen(id)
                .await
                .and_then(|rows| button_row_keys(&rows, choice))
                .ok_or_else(|| {
                    format!("{e}. Read the prompt with read_output and answer it with send_keys.")
                })?;
            self.call(Request::Write { id, data: keys }).await?;
            // OpenCode asks to confirm "Allow always" (the patterns it allows from now on).
            if choice == ApprovalChoice::AllowAlways {
                for _ in 0..6 {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    if self.screen(id).await.is_some_and(|r| shows_confirm(&r)) {
                        self.call(Request::Write {
                            id,
                            data: "\r".into(),
                        })
                        .await?;
                        break;
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(800)).await;
        let v = self.session(id).await?;
        Ok(self.summary(&v).await)
    }

    async fn send_keys(&self, args: &Value) -> ToolResult {
        let id = self.session_arg(args).await?;
        let keys = args
            .get("keys")
            .and_then(Value::as_array)
            .ok_or("keys is required")?;
        let mut data = String::new();
        for k in keys {
            let k = k.as_str().ok_or("keys are strings")?;
            data.push_str(&key_bytes(k)?);
        }
        self.call(Request::Write { id, data }).await?;
        tokio::time::sleep(Duration::from_millis(500)).await;
        self.report(id, 30, 0).await
    }

    async fn restart_session(&self, args: &Value, progress: &Progress) -> ToolResult {
        let id = self.session_arg(args).await?;
        let v = self.session(id).await?;
        let permission = str_arg(args, "permission")
            .map(parse_permission)
            .transpose()?;
        if let Some(p) = permission {
            check_permission(&self.agent_info(v.record.agent).await?, p)?;
        }
        if self.protocol.load(Ordering::Relaxed) < 4 {
            return Err(OLD_SERVICE.into());
        }
        let options = LaunchOptions {
            model: str_arg(args, "model").map(str::to_owned),
            permission,
        };
        let _: SessionView = self.call_as(Request::Relaunch { id, options }).await?;
        let since = termlab_core::model::now_ms();
        // Until the agent draws, the screen still shows how the last run ended.
        let stale = self.screen(id).await;
        let mut grace = START_GRACE;
        if let Some(text) = str_arg(args, "prompt").filter(|t| !t.trim().is_empty()) {
            self.send_when_ready(id, text, stale).await?;
            grace = MESSAGE_GRACE;
        }
        self.after_start(id, since, grace, args, progress).await
    }

    async fn hand_off(&self, args: &Value, progress: &Progress) -> ToolResult {
        let id = self.session_arg(args).await?;
        let agent = parse_agent(str_arg(args, "agent").ok_or("agent is required")?)?;
        let info = self.agent_info(agent).await?;
        let permission = match str_arg(args, "permission") {
            Some(p) => parse_permission(p)?,
            None => default_permission(&info.permissions),
        };
        check_permission(&info, permission)?;
        let since = termlab_core::model::now_ms();
        let v: SessionView = self
            .call_as(Request::HandOff {
                id,
                agent,
                permission,
                model: str_arg(args, "model").map(str::to_owned),
                size: Some(SUBAGENT_SIZE),
            })
            .await?;
        self.remember(v.record.id);
        self.after_start(v.record.id, since, START_GRACE, args, progress)
            .await
    }

    async fn fork_session(&self, args: &Value, progress: &Progress) -> ToolResult {
        let id = self.session_arg(args).await?;
        let since = termlab_core::model::now_ms();
        let v: SessionView = self
            .call_as(Request::Fork {
                id,
                size: Some(SUBAGENT_SIZE),
            })
            .await?;
        let new = v.record.id;
        self.remember(new);
        let mut grace = START_GRACE;
        if let Some(text) = str_arg(args, "prompt").filter(|t| !t.trim().is_empty()) {
            self.send_when_ready(new, text, None).await?;
            grace = MESSAGE_GRACE;
        }
        self.after_start(new, since, grace, args, progress).await
    }

    async fn stop_session(&self, args: &Value) -> ToolResult {
        let id = self.session_arg(args).await?;
        if self.parent().await == Some(id) {
            return Err("that's the session you are running in".into());
        }
        let remove = bool_arg(args, "remove").unwrap_or(false);
        let v = self.session(id).await?;
        if v.live {
            self.call(Request::Stop { id }).await?;
        }
        if !remove {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let v = self.session(id).await?;
            return Ok(self.summary(&v).await);
        }
        for _ in 0..50 {
            if !self.session(id).await?.live {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        self.call(Request::Delete { id }).await?;
        self.mine.lock().expect("mine lock").retain(|s| *s != id);
        Ok(json!({ "removed": id }))
    }

    async fn list_projects(&self) -> ToolResult {
        let folders: Vec<Folder> = self.call_as(Request::ListFolders).await?;
        let sessions = self.sessions().await?;
        let here = self.cwd.as_deref().and_then(|p| p.canonicalize().ok());
        let list: Vec<Value> = folders
            .iter()
            .map(|f| {
                let inside = sessions.iter().filter(|v| v.record.folder_id == f.id);
                json!({
                    "id": f.id,
                    "name": f.name,
                    "path": f.path,
                    "sessions": inside.clone().count(),
                    "running": inside.filter(|v| v.live).count(),
                    "current": here.as_deref() == Some(f.path.as_path()),
                })
            })
            .collect();
        Ok(json!({ "projects": list }))
    }

    /// A project by id, folder path or unique name.
    async fn project_arg(&self, args: &Value) -> Result<Folder, String> {
        let text = args
            .get("project")
            .and_then(|v| match v {
                Value::Number(n) => Some(n.to_string()),
                Value::String(s) => Some(s.trim().to_string()),
                _ => None,
            })
            .filter(|t| !t.is_empty())
            .ok_or("project is required")?;
        let folders: Vec<Folder> = self.call_as(Request::ListFolders).await?;
        if let Some(f) = text
            .parse::<FolderId>()
            .ok()
            .and_then(|id| folders.iter().find(|f| f.id == id))
        {
            return Ok(f.clone());
        }
        let path = Path::new(&text);
        if path.is_absolute() || text.contains('/') || text.contains('\\') {
            let full = match (path.is_absolute(), self.cwd.as_deref()) {
                (true, _) => path.to_path_buf(),
                (false, Some(base)) => base.join(path),
                (false, None) => return Err("pass the project's path as an absolute path".into()),
            };
            let full = full.canonicalize().unwrap_or(full);
            return folders
                .into_iter()
                .find(|f| f.path == full)
                .ok_or_else(|| format!("{} isn't a Termlab project", full.display()));
        }
        let named: Vec<&Folder> = folders.iter().filter(|f| f.name == text).collect();
        match named.as_slice() {
            [f] => Ok((*f).clone()),
            [] => Err(format!("no project is called {text}: see list_projects")),
            _ => Err(format!(
                "several projects are called {text}: give its id or path"
            )),
        }
    }

    async fn remove_project(&self, args: &Value) -> ToolResult {
        let folder = self.project_arg(args).await?;
        let stop = bool_arg(args, "stop_sessions").unwrap_or(false);
        let inside: Vec<SessionView> = self
            .sessions()
            .await?
            .into_iter()
            .filter(|v| v.record.folder_id == folder.id)
            .collect();
        let me = self.parent().await;
        if inside.iter().any(|v| Some(v.record.id) == me) {
            return Err(format!(
                "{} is the project your own session runs in",
                folder.name
            ));
        }
        let running: Vec<SessionId> = inside
            .iter()
            .filter(|v| v.live)
            .map(|v| v.record.id)
            .collect();
        if !running.is_empty() {
            if !stop {
                let ids: Vec<String> = running.iter().map(|id| id.to_string()).collect();
                return Err(format!(
                    "{} has running sessions ({}): stop them, or pass stop_sessions: true",
                    folder.name,
                    ids.join(", ")
                ));
            }
            for id in &running {
                self.call(Request::Stop { id: *id }).await?;
            }
            for _ in 0..100 {
                let still = self
                    .sessions()
                    .await?
                    .iter()
                    .any(|v| v.live && v.record.folder_id == folder.id);
                if !still {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
        self.call(Request::RemoveFolder { id: folder.id }).await?;
        self.mine
            .lock()
            .expect("mine lock")
            .retain(|s| !inside.iter().any(|v| v.record.id == *s));
        Ok(json!({
            "removed": { "id": folder.id, "name": folder.name, "path": folder.path },
            "sessions_removed": inside.len(),
            "stopped": running.len(),
        }))
    }

    async fn plan_usage(&self, args: &Value) -> ToolResult {
        let before: Vec<PlanUsage> = self.call_as(Request::PlanUsage).await?;
        let usage: Vec<PlanUsage> = if bool_arg(args, "refresh").unwrap_or(false) {
            let _: Value = self.call(Request::RefreshPlanUsage).await?;
            // The agents answer in the background: wait until each has, or a while.
            let asked = termlab_core::model::now_ms();
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let now: Vec<PlanUsage> = self.call_as(Request::PlanUsage).await?;
                let fresh = !now.is_empty() && now.iter().all(|u| u.updated_at >= asked);
                if fresh || Instant::now() >= deadline {
                    break now;
                }
            }
        } else {
            before
        };
        let now = termlab_core::model::now_ms();
        let agents: Vec<Value> = usage
            .iter()
            .map(|u| {
                let windows: Vec<Value> = u
                    .windows
                    .iter()
                    .map(|w| {
                        json!({
                            "window": w.label.clone().unwrap_or_else(|| window_name(&w.id)),
                            "usedPercent": (w.used_percentage * 10.0).round() / 10.0,
                            "resets": w.resets_at.map(|at| relative(at, now)),
                        })
                    })
                    .collect();
                let mut out = json!({
                    "agent": u.agent,
                    "plan": u.plan,
                    "windows": windows,
                    "reported": relative(u.updated_at, now),
                });
                if let Some(c) = u.connected {
                    out["signedIn"] = json!(c);
                }
                if let Some(n) = &u.note {
                    out["note"] = json!(n);
                }
                out
            })
            .collect();
        let mut out = json!({ "agents": agents });
        if agents_empty(&out) {
            out["note"] = json!(
                "No agent has reported its limits yet. Claude Code and Codex report them while they run; pass refresh to ask now."
            );
        }
        Ok(out)
    }

    async fn read_transcript(&self, args: &Value) -> ToolResult {
        let id = self.session_arg(args).await?;
        let subagent = str_arg(args, "subagent")
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let entries: Vec<TimelineEntry> = match subagent {
            Some(sub) => {
                self.call_as(Request::SubagentTimeline {
                    id,
                    subagent: sub.to_string(),
                })
                .await?
            }
            None => self.call_as(Request::Timeline { id }).await?,
        };
        let kinds: Option<Vec<String>> = args.get("kinds").and_then(Value::as_array).map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_lowercase)
                .collect()
        });
        let budget = args
            .get("max_chars")
            .and_then(Value::as_u64)
            .map_or(DEFAULT_TRANSCRIPT_CHARS, |n| {
                (n as usize).clamp(1000, MAX_TRANSCRIPT_CHARS)
            });
        let wanted: Vec<&TimelineEntry> = entries
            .iter()
            .filter(|e| {
                kinds
                    .as_ref()
                    .is_none_or(|k| k.iter().any(|k| *k == kind_name(&e.kind)))
            })
            .collect();
        let now = termlab_core::model::now_ms();
        let (picked, omitted) = take_latest(&wanted, budget, |e| e.text.chars().count() + 24);
        let list: Vec<Value> = picked
            .iter()
            .map(|e| {
                json!({
                    "when": relative(e.at, now),
                    "kind": kind_name(&e.kind),
                    "text": e.text,
                })
            })
            .collect();
        let mut out = json!({ "session": id, "entries": list });
        if let Some(sub) = subagent {
            out["subagent"] = json!(sub);
        }
        if omitted > 0 {
            out["omitted"] = json!(format!(
                "{omitted} earlier entries left out: raise max_chars or narrow kinds"
            ));
        }
        if entries.is_empty() && subagent.is_some() {
            out["note"] = json!("No record of that sub-agent: get_session lists them.");
        } else if entries.is_empty() {
            let v = self.session(id).await?;
            out["note"] = json!(
                if matches!(v.record.agent, AgentId::Claude | AgentId::Codex) {
                    "Nothing recorded yet."
                } else {
                    "Termlab can't read this agent's conversation: use read_output."
                }
            );
        }
        Ok(out)
    }

    async fn find_conversations(&self, args: &Value) -> ToolResult {
        let everywhere = bool_arg(args, "everywhere").unwrap_or(false);
        let folder_id = if everywhere {
            None
        } else {
            Some(match str_arg(args, "project") {
                Some(_) => self.project_arg(args).await?.id,
                None => self.folder_lookup(None, false).await?.id,
            })
        };
        let agent = str_arg(args, "agent").map(parse_agent).transpose()?;
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(50, |n| (n as usize).clamp(1, 500));
        let found: Vec<Value> = self
            .call_as(Request::Discover {
                folder_id,
                everywhere,
            })
            .await?;
        let now = termlab_core::model::now_ms();
        let list: Vec<Value> = found
            .into_iter()
            .filter(|d| {
                agent.is_none_or(|a| d.get("agent").and_then(Value::as_str) == Some(a.as_str()))
            })
            .take(limit)
            .map(|d| {
                let mut out = json!({
                    "agent": d["agent"],
                    "agentSessionId": d["agentSessionId"],
                    "title": d["title"],
                    "folder": d["cwd"],
                    "lastActive": d["lastActivityAt"].as_i64().map(|at| relative(at, now)),
                });
                if !d["termlabSession"].is_null() {
                    out["termlabSession"] = d["termlabSession"].clone();
                }
                if d["runningElsewhere"].as_bool() == Some(true) {
                    out["runningOutsideTermlab"] = json!(true);
                }
                out
            })
            .collect();
        Ok(json!({ "conversations": list }))
    }

    /// The running sessions a scope covers, never the caller's own.
    async fn scoped(&self, args: &Value) -> Result<Vec<SessionView>, String> {
        let parent = self.parent().await;
        let folder = match str_arg(args, "scope").unwrap_or("mine") {
            "mine" => None,
            "project" => Some(match str_arg(args, "project") {
                Some(_) => self.project_arg(args).await?.id,
                None => self.folder_lookup(None, false).await?.id,
            }),
            other => return Err(format!("scope is mine or project, not {other}")),
        };
        Ok(self
            .sessions()
            .await?
            .into_iter()
            .filter(|v| v.live && Some(v.record.id) != parent)
            .filter(|v| match folder {
                Some(f) => v.record.folder_id == f,
                None => self.is_mine(v, parent),
            })
            .collect())
    }

    async fn broadcast(&self, args: &Value) -> ToolResult {
        let text = str_arg(args, "text")
            .filter(|t| !t.trim().is_empty())
            .ok_or("text is required")?;
        let mut sent = Vec::new();
        let mut failed = Vec::new();
        for v in self.scoped(args).await? {
            let id = v.record.id;
            match self
                .call(Request::SendMessage {
                    id,
                    text: text.to_string(),
                })
                .await
            {
                Ok(_) => sent.push(id),
                Err(e) => failed.push(json!({ "session": id, "error": e })),
            }
        }
        let mut out = json!({ "sentTo": sent });
        if !failed.is_empty() {
            out["failed"] = json!(failed);
        }
        if sent.is_empty() && failed.is_empty() {
            out["note"] = json!("No running sessions in scope.");
        }
        Ok(out)
    }

    async fn stop_idle(&self, args: &Value) -> ToolResult {
        let idle: Vec<SessionId> = self
            .scoped(args)
            .await?
            .into_iter()
            .filter(|v| v.record.status == SessionStatus::Idle)
            .map(|v| v.record.id)
            .collect();
        for id in &idle {
            self.call(Request::Stop { id: *id }).await?;
        }
        Ok(json!({ "stopped": idle }))
    }

    async fn add_project(&self, args: &Value) -> ToolResult {
        let path = str_arg(args, "path")
            .filter(|p| !p.trim().is_empty())
            .ok_or("path is required")?;
        let f = self.folder_lookup(Some(path), true).await?;
        Ok(json!({ "id": f.id, "name": f.name, "path": f.path }))
    }

    async fn preview_command(&self, args: &Value) -> ToolResult {
        let (request, later) = self.start_request(args, false).await?;
        let command: String = self
            .call_as(Request::PreviewCommand {
                request,
                id: SessionId::new(),
            })
            .await?;
        let mut out = json!({ "command": command });
        if later.is_some() {
            out["note"] = json!(
                "This agent can't start with a prompt: start_agent types it in once the agent is ready."
            );
        }
        Ok(out)
    }

    async fn get_diff(&self, args: &Value) -> ToolResult {
        let id = self.session_arg(args).await?;
        let diff: String = self.call_as(Request::Diff { id }).await?;
        if diff.trim().is_empty() {
            return Ok(json!("No changes since the session started."));
        }
        Ok(Value::String(truncate(&diff, MAX_DIFF_CHARS)))
    }

    async fn update_session(&self, args: &Value) -> ToolResult {
        let id = self.session_arg(args).await?;
        if let Some(title) = str_arg(args, "title") {
            self.call(Request::SetTitle {
                id,
                title: title.to_string(),
            })
            .await?;
        }
        if let Some(on_hold) = bool_arg(args, "on_hold") {
            self.call(Request::SetOnHold { id, on_hold }).await?;
        }
        let v = self.session(id).await?;
        Ok(self.summary(&v).await)
    }
}

const OLD_SERVICE: &str = "Termlab's background service is older than this tool. Restart it \
from the banner in the Termlab window (its sessions are resumed), then try again.";

/// One session being waited on.
struct Watch {
    id: SessionId,
    since_ms: i64,
    started: Instant,
    /// Set after a message or start: idle doesn't count until the agent has been seen
    /// working, or this long has passed.
    grace: Option<Duration>,
    seen_running: bool,
    idle_since: Option<Instant>,
}

impl Watch {
    fn new(id: SessionId, since_ms: i64, grace: Option<Duration>) -> Self {
        Self {
            id,
            since_ms,
            started: Instant::now(),
            grace,
            seen_running: false,
            idle_since: None,
        }
    }

    /// Whether the session has settled: exited, needs an answer, or stayed idle `settle`.
    fn observe(&mut self, v: &SessionView, settle: Duration) -> bool {
        if !v.live {
            return true;
        }
        match v.record.status {
            SessionStatus::NeedsYou | SessionStatus::Done | SessionStatus::Error => true,
            SessionStatus::Running => {
                self.seen_running = true;
                self.idle_since = None;
                false
            }
            SessionStatus::Idle => {
                let waiting_to_start =
                    !self.seen_running && self.grace.is_some_and(|g| self.started.elapsed() < g);
                if waiting_to_start {
                    return false;
                }
                self.idle_since.get_or_insert_with(Instant::now).elapsed() >= settle
            }
        }
    }
}

// ---- connecting -----------------------------------------------------------------------

async fn connect_or_start(dirs: &DataDirs) -> Result<(Arc<Client>, DaemonInfo), String> {
    let socket = dirs.daemon_socket();
    if let Ok(client) = Client::connect(&socket).await {
        let info = hello(&client).await?;
        return Ok((client, info));
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    spawn_detached(&exe, &dirs.root)
        .map_err(|e| format!("couldn't start Termlab's background service: {e}"))?;
    let start = Instant::now();
    loop {
        if let Ok(client) = Client::connect(&socket).await {
            let info = hello(&client).await?;
            return Ok((client, info));
        }
        if start.elapsed() > Duration::from_secs(20) {
            return Err(
                "Termlab's background service didn't start: see termlabd.log in Termlab's data folder"
                    .into(),
            );
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn hello(client: &Client) -> Result<DaemonInfo, String> {
    client
        .call_as(Request::Hello {
            protocol: PROTOCOL_VERSION,
        })
        .await
}

/// Starts the daemon in its own process group, so it outlives this server (as the app does).
fn spawn_detached(bin: &Path, data_dir: &Path) -> std::io::Result<()> {
    let mut cmd = std::process::Command::new(bin);
    cmd.arg("--data-dir")
        .arg(data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    cmd.spawn().map(|_| ())
}

// ---- helpers ------------------------------------------------------------------------

fn summary(v: &SessionView, folders: &HashMap<FolderId, PathBuf>) -> Value {
    let r = &v.record;
    let mut out = json!({
        "id": r.id,
        "agent": r.agent,
        "title": r.title,
        "status": r.status,
        "running": v.live,
        "model": r.model.clone().or_else(|| v.usage.as_ref().and_then(|u| u.model.clone())),
        "permission": r.permission_mode,
        "folder": folders.get(&r.folder_id),
        "agentSessionId": r.agent_session_id,
    });
    if let Some(a) = &v.approval {
        out["approval"] = json!({
            "kind": a.kind,
            "question": a.question,
            "detail": a.detail,
            "options": a.options.iter().map(|o| format!("{}. {}", o.number, o.label)).collect::<Vec<_>>(),
        });
    }
    if let Some(p) = v.context_percent {
        out["contextPercent"] = json!(p);
    }
    if let Some(code) = r.exit_code {
        out["exitCode"] = json!(code);
    }
    if r.on_hold {
        out["onHold"] = json!(true);
    }
    if let Some(p) = r.parent {
        out["parent"] = json!(p);
    }
    out
}

/// The last `n` lines, without runs of blank lines.
fn tail_text(rows: &[String], n: usize) -> String {
    let mut lines: Vec<&str> = Vec::new();
    for r in rows {
        let r = r.trim_end();
        if r.is_empty() && lines.last().is_none_or(|l| l.is_empty()) {
            continue;
        }
        lines.push(r);
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    let from = lines.len().saturating_sub(n);
    lines[from..].join("\n")
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… ({} more characters)", &s[..end], s.len() - end)
}

fn first_line(text: &str) -> String {
    let line = text.lines().next().unwrap_or(text).trim();
    match line.char_indices().nth(80) {
        Some((i, _)) => format!("{}…", &line[..i]),
        None => line.to_string(),
    }
}

fn agents_empty(out: &Value) -> bool {
    out["agents"].as_array().is_none_or(Vec::is_empty)
}

fn window_name(id: &str) -> String {
    match id {
        "five_hour" => "5 hours".into(),
        "seven_day" => "week".into(),
        "spend_limit" => "spend limit".into(),
        other => other.replace('_', " "),
    }
}

fn kind_name(kind: &TimelineKind) -> &'static str {
    match kind {
        TimelineKind::Prompt => "prompt",
        TimelineKind::Tool => "tool",
        TimelineKind::Message => "message",
        TimelineKind::Hook => "hook",
    }
}

/// The latest items whose sizes fit in `budget` (at least one), oldest first, and how many
/// earlier ones were left out.
fn take_latest<T: Copy>(items: &[T], budget: usize, size: impl Fn(T) -> usize) -> (Vec<T>, usize) {
    let mut used = 0;
    let mut start = items.len();
    while start > 0 {
        let s = size(items[start - 1]);
        if used + s > budget && start < items.len() {
            break;
        }
        used += s;
        start -= 1;
    }
    (items[start..].to_vec(), start)
}

/// A time relative to now: "3 min ago", "in 2 h 5 min".
fn relative(at: i64, now: i64) -> String {
    let secs = (at - now).abs() / 1000;
    let span = if secs < 60 {
        "under a minute".to_string()
    } else if secs < 3600 {
        format!("{} min", secs / 60)
    } else if secs < 48 * 3600 {
        let (h, m) = (secs / 3600, secs % 3600 / 60);
        if m == 0 {
            format!("{h} h")
        } else {
            format!("{h} h {m} min")
        }
    } else {
        format!("{} days", secs / 86_400)
    };
    if at >= now {
        format!("in {span}")
    } else {
        format!("{span} ago")
    }
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn bool_arg(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

fn lines_arg(args: &Value) -> usize {
    args.get("lines")
        .and_then(Value::as_u64)
        .map_or(DEFAULT_LINES, |n| (n as usize).clamp(1, MAX_LINES))
}

fn timeout_arg(args: &Value) -> Duration {
    let secs = args
        .get("timeout_seconds")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_WAIT_SECS)
        .clamp(1, MAX_WAIT_SECS);
    Duration::from_secs(secs)
}

/// An agent by its id, command or name ("opencode", "Claude Code", "grok", "agy").
fn parse_agent(text: &str) -> Result<AgentId, String> {
    let key: String = text
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect();
    let agent = match key.as_str() {
        "claude" | "claudecode" => AgentId::Claude,
        "codex" | "codexcli" | "openai" => AgentId::Codex,
        "opencode" => AgentId::Opencode,
        "gemini" | "geminicli" => AgentId::Gemini,
        "copilot" | "copilotcli" | "githubcopilot" => AgentId::Copilot,
        // Also by the names it had as the Cursor CLI.
        "grok" | "grokbuild" | "grokcli" | "cursor" | "cursoragent" | "cursorcli" => AgentId::Grok,
        "amp" => AgentId::Amp,
        "qwen" | "qwencode" => AgentId::Qwen,
        "droid" | "factory" => AgentId::Droid,
        "goose" => AgentId::Goose,
        "crush" => AgentId::Crush,
        "aider" => AgentId::Aider,
        "vibe" | "mistral" | "mistralvibe" => AgentId::Vibe,
        "antigravity" | "agy" => AgentId::Antigravity,
        "shell" | "terminal" => AgentId::Shell,
        _ => return Err(format!("unknown agent {text:?}: see list_agents")),
    };
    Ok(agent)
}

/// A permission mode by Termlab's name or a common one for it.
fn parse_permission(text: &str) -> Result<PermissionPreset, String> {
    let key: String = text
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect();
    Ok(match key.as_str() {
        "askfirst" | "ask" | "manual" | "default" | "suggest" => PermissionPreset::AskFirst,
        "autoedit" | "acceptedits" | "edits" | "autoedits" => PermissionPreset::AutoEdit,
        "fullauto" | "auto" | "automode" | "yolo" | "bypass" | "bypasspermissions"
        | "dangerous" => PermissionPreset::FullAuto,
        _ => {
            return Err(format!(
                "permission must be ask_first, auto_edit or full_auto, not {text:?}"
            ));
        }
    })
}

/// Auto-edit where the agent has it (a sub-agent can work, and asks before commands), else
/// the most careful mode it has.
fn default_permission(supported: &[PermissionPreset]) -> PermissionPreset {
    [
        PermissionPreset::AutoEdit,
        PermissionPreset::AskFirst,
        PermissionPreset::FullAuto,
    ]
    .into_iter()
    .find(|p| supported.contains(p))
    .unwrap_or(PermissionPreset::AskFirst)
}

fn check_permission(info: &AgentInfo, p: PermissionPreset) -> Result<(), String> {
    if info.permissions.contains(&p) {
        return Ok(());
    }
    let ok: Vec<&str> = info.permissions.iter().map(|p| p.as_str()).collect();
    Err(format!(
        "{} can't run with {}: it supports {}",
        info.name,
        p.as_str(),
        ok.join(", ")
    ))
}

/// The keys that pick `choice` on a row of buttons at the bottom of the screen, as OpenCode
/// draws its permission dialog (`Allow once   Allow always   Reject`, ⇆ to move, Enter to
/// confirm). The first button is selected when the dialog opens.
fn button_row_keys(rows: &[String], choice: ApprovalChoice) -> Option<String> {
    let last = rows.iter().rposition(|r| !r.trim().is_empty())?;
    rows[last.saturating_sub(15)..=last]
        .iter()
        .rev()
        .find_map(|row| {
            let row = row.trim_start_matches(|c: char| c.is_whitespace() || "┃│║|".contains(c));
            let labels: Vec<&str> = row
                .split("  ")
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .take_while(|l| termlab_core::status::classify(l).is_some())
                .collect();
            let first_allows = labels
                .first()
                .is_some_and(|l| termlab_core::status::classify(l) != Some(ApprovalChoice::Deny));
            if labels.len() < 2 || !first_allows {
                return None;
            }
            let at = labels
                .iter()
                .position(|l| termlab_core::status::classify(l) == Some(choice))?;
            Some(format!("{}\r", "\x1b[C".repeat(at)))
        })
}

/// OpenCode's confirmation after "Allow always": `Confirm   Cancel`, Confirm selected.
fn shows_confirm(rows: &[String]) -> bool {
    let Some(last) = rows.iter().rposition(|r| !r.trim().is_empty()) else {
        return false;
    };
    rows[last.saturating_sub(6)..=last].iter().any(|row| {
        let row = row.trim_start_matches(|c: char| c.is_whitespace() || "┃│║|".contains(c));
        row.starts_with("Confirm") && row.contains("Cancel")
    })
}

/// The bytes a named key sends.
fn key_bytes(name: &str) -> Result<String, String> {
    if let Some(text) = name.strip_prefix("text:") {
        return Ok(text.to_string());
    }
    let lower = name.trim().to_lowercase().replace('_', "-");
    let s = match lower.as_str() {
        "enter" | "return" => "\r",
        "escape" | "esc" => "\x1b",
        "tab" => "\t",
        "shift-tab" | "backtab" => "\x1b[Z",
        "backspace" => "\x7f",
        "delete" | "del" => "\x1b[3~",
        "space" => " ",
        "up" => "\x1b[A",
        "down" => "\x1b[B",
        "right" => "\x1b[C",
        "left" => "\x1b[D",
        "home" => "\x1b[H",
        "end" => "\x1b[F",
        "pageup" | "page-up" => "\x1b[5~",
        "pagedown" | "page-down" => "\x1b[6~",
        _ => {
            if let Some(c) = lower.strip_prefix("ctrl-").and_then(|r| {
                let mut chars = r.chars();
                let c = chars.next()?;
                chars.next().is_none().then_some(c)
            }) && c.is_ascii_lowercase()
            {
                return Ok(((c as u8 - b'a' + 1) as char).to_string());
            }
            if name.chars().count() == 1 {
                return Ok(name.to_string());
            }
            return Err(format!(
                "unknown key {name:?}: use a key name (enter, escape, down, ctrl-c…) or text:<characters>"
            ));
        }
    };
    Ok(s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agents_and_permissions_parse_by_their_common_names() {
        assert_eq!(parse_agent("OpenCode").unwrap(), AgentId::Opencode);
        assert_eq!(parse_agent("Claude Code").unwrap(), AgentId::Claude);
        assert_eq!(parse_agent("Grok Build").unwrap(), AgentId::Grok);
        assert_eq!(parse_agent("cursor-agent").unwrap(), AgentId::Grok);
        assert!(parse_agent("nope").is_err());
        assert_eq!(
            parse_permission("auto").unwrap(),
            PermissionPreset::FullAuto
        );
        assert_eq!(
            parse_permission("yolo").unwrap(),
            PermissionPreset::FullAuto
        );
        assert_eq!(
            parse_permission("acceptEdits").unwrap(),
            PermissionPreset::AutoEdit
        );
        assert_eq!(
            parse_permission("ask_first").unwrap(),
            PermissionPreset::AskFirst
        );
    }

    #[test]
    fn the_default_permission_is_auto_edit_where_there_is_one() {
        use PermissionPreset::*;
        assert_eq!(
            default_permission(&[AskFirst, AutoEdit, FullAuto]),
            AutoEdit
        );
        assert_eq!(default_permission(&[AskFirst, FullAuto]), AskFirst);
        assert_eq!(default_permission(&[FullAuto]), FullAuto);
    }

    #[test]
    fn keys_map_to_terminal_bytes() {
        assert_eq!(key_bytes("enter").unwrap(), "\r");
        assert_eq!(key_bytes("ctrl-c").unwrap(), "\x03");
        assert_eq!(key_bytes("Down").unwrap(), "\x1b[B");
        assert_eq!(key_bytes("text:hello").unwrap(), "hello");
        assert_eq!(key_bytes("y").unwrap(), "y");
        assert!(key_bytes("hello").is_err());
    }

    #[test]
    fn opencodes_buttons_are_picked_with_arrow_keys() {
        let rows: Vec<String> = [
            "  ┃  △ Permission required",
            "  ┃  $ ls -la",
            "  ┃",
            "  ┃   Allow once   Allow always   Reject                ctrl+f fullscreen  ⇆ select  enter confirm",
            "  ┃",
        ]
        .map(String::from)
        .to_vec();
        assert_eq!(
            button_row_keys(&rows, ApprovalChoice::AllowOnce).unwrap(),
            "\r"
        );
        assert_eq!(
            button_row_keys(&rows, ApprovalChoice::AllowAlways).unwrap(),
            "\x1b[C\r"
        );
        assert_eq!(
            button_row_keys(&rows, ApprovalChoice::Deny).unwrap(),
            "\x1b[C\x1b[C\r"
        );
        let plain: Vec<String> = vec!["just some output".into()];
        assert!(button_row_keys(&plain, ApprovalChoice::AllowOnce).is_none());
    }

    #[test]
    fn the_tail_drops_blank_runs() {
        let rows: Vec<String> = ["a", "", "", "b", "", "c", "", ""]
            .map(String::from)
            .to_vec();
        assert_eq!(tail_text(&rows, 10), "a\n\nb\n\nc");
        assert_eq!(tail_text(&rows, 2), "\nc");
    }

    #[test]
    fn transcripts_keep_the_latest_entries_that_fit() {
        let sizes = [5, 5, 5, 5];
        assert_eq!(take_latest(&sizes, 12, |s| s), (vec![5, 5], 2));
        assert_eq!(take_latest(&sizes, 100, |s| s), (vec![5, 5, 5, 5], 0));
        // One entry larger than the budget is still returned.
        assert_eq!(take_latest(&[50], 10, |s| s), (vec![50], 0));
        assert_eq!(take_latest::<usize>(&[], 10, |s| s), (vec![], 0));
    }

    #[test]
    fn times_read_relative_to_now() {
        let now = 1_000_000_000;
        assert_eq!(relative(now - 30_000, now), "under a minute ago");
        assert_eq!(relative(now - 5 * 60_000, now), "5 min ago");
        assert_eq!(relative(now + 125 * 60_000, now), "in 2 h 5 min");
        assert_eq!(relative(now + 3 * 3_600_000, now), "in 3 h");
        assert_eq!(relative(now - 3 * 86_400_000, now), "3 days ago");
    }

    #[test]
    fn every_tool_has_a_schema() {
        let tools = tools();
        let tools = tools.as_array().unwrap();
        assert!(tools.len() >= 24);
        for t in tools {
            assert!(t["name"].is_string());
            assert_eq!(t["inputSchema"]["type"], "object");
        }
    }
}
