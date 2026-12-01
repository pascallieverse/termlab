//! OpenCode (`opencode`). Verified against opencode 1.3.3.
//!
//! - Model: `-m, --model <provider/model>`.
//! - First message: `--prompt <text>`.
//! - Resume: `-s, --session <id>`; fork: `-s <id> --fork`. OpenCode picks its own ids
//!   (`ses_…`), so they are found in its database once the first message is sent.
//! - Permissions have no flag: the `OPENCODE_PERMISSION` variable holds JSON that OpenCode
//!   merges over the `permission` section of the user's config, for this run only.
//! - Sessions, messages and sub-agent sessions live in OpenCode's SQLite database,
//!   `~/.local/share/opencode/opencode.db` (`$XDG_DATA_HOME`, or `OPENCODE_DB`). Termlab
//!   opens it read-only.
//! - Hooks: OpenCode's status events are only reachable through a JS plugin, so status comes
//!   from the screen heuristics.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::Value;

use super::{
    AgentAdapter, CommandSpec, LaunchRequest, PastSession, SUBAGENT_QUIET_MS, StatusHints, home,
    one_line, same_dir,
};
use crate::env::UserEnv;
use crate::model::{AgentId, Millis, PermissionPreset, SubAgent, Usage};

const DISCOVERY_LIMIT: usize = 40;
const DISCOVER_ALL_LIMIT: usize = 200;

/// The variable OpenCode reads extra permission rules from.
const PERMISSION_VAR: &str = "OPENCODE_PERMISSION";

/// `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode` (on every platform: OpenCode
/// uses the XDG layout on macOS and Windows too).
fn data_dir(env: &UserEnv) -> Option<PathBuf> {
    env.get("XDG_DATA_HOME")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| home(env).map(|h| h.join(".local").join("share")))
        .map(|d| d.join("opencode"))
}

fn state_dir(env: &UserEnv) -> Option<PathBuf> {
    env.get("XDG_STATE_HOME")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| home(env).map(|h| h.join(".local").join("state")))
        .map(|d| d.join("opencode"))
}

fn cache_dir(env: &UserEnv) -> Option<PathBuf> {
    env.get("XDG_CACHE_HOME")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| home(env).map(|h| h.join(".cache")))
        .map(|d| d.join("opencode"))
}

/// OpenCode's database: `OPENCODE_DB` (absolute, or relative to the data dir), else
/// `opencode.db` in the data dir (the file the `latest` release channel uses).
fn db_path(env: &UserEnv) -> Option<PathBuf> {
    let data = data_dir(env)?;
    match env.get("OPENCODE_DB").filter(|p| !p.is_empty()) {
        Some(":memory:") => None,
        Some(p) if Path::new(p).is_absolute() => Some(PathBuf::from(p)),
        Some(p) => Some(data.join(p)),
        None => Some(data.join("opencode.db")),
    }
}

fn open_db(env: &UserEnv) -> Option<Connection> {
    let path = db_path(env).filter(|p| p.is_file())?;
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(500));
    Some(conn)
}

/// One row of OpenCode's `session` table.
#[derive(Debug, Clone, PartialEq, Eq)]
struct OcSession {
    id: String,
    parent: Option<String>,
    cwd: PathBuf,
    title: String,
    created: Millis,
    updated: Millis,
}

const SESSION_COLUMNS: &str =
    "id, parent_id, directory, title, time_created, time_updated FROM session";

fn session_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<OcSession> {
    Ok(OcSession {
        id: r.get(0)?,
        parent: r.get(1)?,
        cwd: PathBuf::from(r.get::<_, String>(2)?),
        title: r.get(3)?,
        created: r.get(4)?,
        updated: r.get(5)?,
    })
}

/// Top-level (not sub-agent), unarchived sessions, newest activity first.
fn top_sessions(conn: &Connection, limit: usize) -> Vec<OcSession> {
    let sql = format!(
        "SELECT {SESSION_COLUMNS} WHERE parent_id IS NULL AND time_archived IS NULL \
         ORDER BY time_updated DESC LIMIT ?1"
    );
    conn.prepare(&sql)
        .and_then(|mut st| {
            st.query_map([limit as i64], session_from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap_or_default()
}

/// The title OpenCode shows, or None while it is still the placeholder it starts with
/// ("New session - 2026-06-23T14:27:09.122Z", "Child session - …").
fn real_title(title: &str) -> Option<&str> {
    let t = title.trim();
    let placeholder = ["New session - ", "Child session - "]
        .iter()
        .any(|p| t.starts_with(p));
    (!t.is_empty() && !placeholder).then_some(t)
}

fn past_sessions(env: &UserEnv, folder: Option<&Path>, limit: usize) -> Vec<PastSession> {
    let Some(conn) = open_db(env) else {
        return Vec::new();
    };
    // Filtering by folder happens here (paths are compared canonically), so read more rows.
    let rows = top_sessions(&conn, if folder.is_some() { 1_000 } else { limit });
    rows.into_iter()
        .filter(|s| folder.is_none_or(|f| same_dir(&s.cwd, f)))
        .take(limit)
        .map(|s| PastSession {
            agent: AgentId::Opencode,
            title: one_line(
                real_title(&s.title).unwrap_or("Untitled OpenCode session"),
                100,
            ),
            agent_session_id: s.id,
            cwd: s.cwd,
            last_activity_at: s.updated,
            path: db_path(env).unwrap_or_default(),
        })
        .collect()
}

/// The `data` JSON of a session's messages, oldest first (`last`: only the newest `n`).
fn message_data(conn: &Connection, session: &str, last: Option<usize>) -> Vec<Value> {
    // A negative LIMIT means no limit in SQLite.
    let limit = last.map_or(-1, |n| n as i64);
    let mut out: Vec<Value> = conn
        .prepare(
            "SELECT data FROM message WHERE session_id = ?1 \
             ORDER BY time_created DESC, id DESC LIMIT ?2",
        )
        .and_then(|mut st| {
            st.query_map(params![session, limit], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap_or_default()
        .iter()
        .filter_map(|d| serde_json::from_str(d).ok())
        .collect();
    out.reverse();
    out
}

/// A sub-agent's turn is over when its newest message is an assistant reply that completed
/// and didn't stop to call tools.
fn finished(last: Option<&Value>) -> bool {
    last.is_some_and(|m| {
        m.get("role").and_then(Value::as_str) == Some("assistant")
            && m.pointer("/time/completed").is_some_and(|c| !c.is_null())
            && m.get("finish")
                .and_then(Value::as_str)
                .is_some_and(|f| f != "tool-calls")
    })
}

/// "Audit asset URLs (@explore subagent)" → ("explore", "Audit asset URLs").
fn split_subagent_title(title: &str) -> (Option<String>, String) {
    let t = title.trim();
    if let Some(rest) = t.strip_suffix(" subagent)")
        && let Some(open) = rest.rfind(" (@")
    {
        let agent = rest[open + 3..].trim();
        if !agent.is_empty() {
            return (Some(agent.to_string()), rest[..open].trim().to_string());
        }
    }
    (None, t.to_string())
}

fn tokens(v: &Value, key: &str) -> u64 {
    v.pointer(key).and_then(Value::as_u64).unwrap_or(0)
}

/// Context size and totals from a session's assistant messages (each carries its own
/// `tokens` and `cost`; `cost` is what OpenCode computed from the provider's prices).
fn usage_from_messages(
    messages: &[Value],
    window: impl Fn(&str, &str) -> Option<u64>,
) -> Option<Usage> {
    let assistant: Vec<&Value> = messages
        .iter()
        .filter(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
        .collect();
    let last = assistant
        .iter()
        .rev()
        .find(|m| tokens(m, "/tokens/input") + tokens(m, "/tokens/output") > 0)?;
    let context_tokens = tokens(last, "/tokens/input")
        + tokens(last, "/tokens/output")
        + tokens(last, "/tokens/reasoning")
        + tokens(last, "/tokens/cache/read")
        + tokens(last, "/tokens/cache/write");
    let total_tokens = assistant
        .iter()
        .map(|m| {
            tokens(m, "/tokens/input")
                + tokens(m, "/tokens/cache/write")
                + tokens(m, "/tokens/output")
                + tokens(m, "/tokens/reasoning")
        })
        .sum();
    let cost: f64 = assistant
        .iter()
        .filter_map(|m| m.get("cost").and_then(Value::as_f64))
        .sum();
    let provider = last.get("providerID").and_then(Value::as_str);
    let model = last.get("modelID").and_then(Value::as_str);
    Some(Usage {
        context_tokens,
        context_window: provider.zip(model).and_then(|(p, m)| window(p, m)),
        total_tokens,
        // Zero for subscriptions and free models.
        cost_usd: (cost > 0.0).then_some(cost),
        model: model.map(|m| match provider {
            Some(p) => format!("{p}/{m}"),
            None => m.to_string(),
        }),
    })
}

/// Context windows from OpenCode's cache of models.dev (`~/.cache/opencode/models.json`,
/// `{provider: {models: {model: {limit: {context}}}}}`). The file is several MB, so each
/// model's answer is remembered.
fn context_window(env: &UserEnv, provider: &str, model: &str) -> Option<u64> {
    static KNOWN: LazyLock<Mutex<HashMap<String, Option<u64>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    let key = format!("{provider}/{model}");
    if let Some(hit) = KNOWN.lock().ok()?.get(&key) {
        return *hit;
    }
    let found = cache_dir(env)
        .and_then(|d| std::fs::read_to_string(d.join("models.json")).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| {
            v.get(provider)?
                .get("models")?
                .get(model)?
                .pointer("/limit/context")?
                .as_u64()
        });
    KNOWN.lock().ok()?.insert(key, found);
    found
}

pub struct OpencodeAdapter;

impl OpencodeAdapter {
    /// Rules merged over the user's `permission` config for this run. Later rules win in
    /// OpenCode, and these come last, so they also override what an agent sets for itself:
    /// keys an agent restricts (the plan agent denies `edit`) are only set where the preset
    /// needs them.
    ///
    /// OpenCode's own defaults allow every tool except reading `.env` files, leaving the
    /// project folder (`external_directory`) and repeated identical calls (`doom_loop`).
    pub(crate) fn permission_rules(p: PermissionPreset) -> &'static str {
        match p {
            PermissionPreset::AskFirst => r#"{"edit":"ask","bash":"ask","webfetch":"ask"}"#,
            PermissionPreset::AutoEdit => r#"{"bash":"ask","webfetch":"ask"}"#,
            PermissionPreset::FullAuto => {
                r#"{"bash":"allow","webfetch":"allow","external_directory":"allow","doom_loop":"allow"}"#
            }
        }
    }

    fn options(req: &LaunchRequest) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(model) = req.model() {
            args.extend(["--model".into(), model.into()]);
        }
        if let Some(msg) = req.first_message() {
            args.extend(["--prompt".into(), msg.into()]);
        }
        args
    }

    fn spec(req: &LaunchRequest, mut args: Vec<String>, id: Option<String>) -> CommandSpec {
        args.extend(Self::options(req));
        let mut spec = CommandSpec::new(req, args, id);
        spec.env.push((
            PERMISSION_VAR.into(),
            Self::permission_rules(req.permission).into(),
        ));
        spec
    }
}

impl AgentAdapter for OpencodeAdapter {
    fn id(&self) -> AgentId {
        AgentId::Opencode
    }

    fn binary_name(&self) -> &'static str {
        "opencode"
    }

    fn install(&self) -> Option<super::Installer> {
        Some(super::Installer {
            unix: Some("curl -fsSL https://opencode.ai/install | bash"),
            windows: None,
            url: "https://opencode.ai/docs",
            dirs: &[".opencode/bin"],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::Npm("opencode-ai"))
    }

    fn self_update(&self) -> Option<&'static [&'static str]> {
        Some(&["upgrade"])
    }

    /// OpenCode talks to many providers with keys from its own `auth.json` or the
    /// environment, so an API key in the environment says nothing about this session.
    fn api_key_vars(&self) -> &'static [&'static str] {
        &[]
    }

    /// The user's favourite models, then the recently used ones, from OpenCode's own
    /// `~/.local/state/opencode/model.json` (`favorite` / `recent`: `{providerID, modelID}`).
    fn model_suggestions(&self, env: &UserEnv) -> Vec<String> {
        let Some(v) = state_dir(env)
            .and_then(|d| std::fs::read_to_string(d.join("model.json")).ok())
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        else {
            return Vec::new();
        };
        let mut out: Vec<String> = Vec::new();
        for list in ["favorite", "recent"] {
            for m in v.get(list).and_then(Value::as_array).into_iter().flatten() {
                let (Some(p), Some(id)) = (
                    m.get("providerID").and_then(Value::as_str),
                    m.get("modelID").and_then(Value::as_str),
                ) else {
                    continue;
                };
                let name = format!("{p}/{id}");
                if !out.contains(&name) {
                    out.push(name);
                }
            }
        }
        out
    }

    fn can_resume(&self) -> bool {
        true
    }

    fn can_fork(&self) -> bool {
        true
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        Self::spec(req, Vec::new(), None)
    }

    fn resume(&self, agent_session_id: &str, req: &LaunchRequest) -> Option<CommandSpec> {
        Some(Self::spec(
            req,
            vec!["--session".into(), agent_session_id.into()],
            Some(agent_session_id.into()),
        ))
    }

    /// `--session <id> --fork` copies the conversation into a new session; its id is found
    /// in the database like a new session's.
    fn fork(&self, agent_session_id: &str, req: &LaunchRequest) -> Option<CommandSpec> {
        Some(Self::spec(
            req,
            vec!["--session".into(), agent_session_id.into(), "--fork".into()],
            None,
        ))
    }

    fn discover(&self, folder: &Path, env: &UserEnv) -> Vec<PastSession> {
        past_sessions(env, Some(folder), DISCOVERY_LIMIT)
    }

    fn discover_all(&self, env: &UserEnv) -> Vec<PastSession> {
        past_sessions(env, None, DISCOVER_ALL_LIMIT)
    }

    /// The oldest top-level session created in `folder` since the Termlab session began.
    /// OpenCode writes a session once the first message is sent.
    fn find_started_session(
        &self,
        folder: &Path,
        since: Millis,
        claimed: &HashSet<String>,
        env: &UserEnv,
    ) -> Option<(String, Option<PathBuf>)> {
        let conn = open_db(env)?;
        let sql = format!(
            "SELECT {SESSION_COLUMNS} WHERE parent_id IS NULL AND time_created >= ?1 \
             ORDER BY time_created ASC LIMIT 50"
        );
        let rows: Vec<OcSession> = conn
            .prepare(&sql)
            .and_then(|mut st| {
                st.query_map([since - 5_000], session_from_row)?
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
            .ok()?;
        rows.into_iter()
            .filter(|s| !claimed.contains(&s.id))
            .find(|s| same_dir(&s.cwd, folder))
            .map(|s| (s.id, None))
    }

    /// Sessions OpenCode's task tool started from this one (`parent_id`). Their titles read
    /// "<what it was asked> (@<agent> subagent)".
    fn subagents(
        &self,
        agent_session_id: &str,
        _transcript: Option<&Path>,
        _since: Millis,
        now: Millis,
        env: &UserEnv,
    ) -> Vec<SubAgent> {
        let Some(conn) = open_db(env) else {
            return Vec::new();
        };
        let sql = format!("SELECT {SESSION_COLUMNS} WHERE parent_id = ?1 ORDER BY time_created");
        let children: Vec<OcSession> = conn
            .prepare(&sql)
            .and_then(|mut st| {
                st.query_map([agent_session_id], session_from_row)?
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
            .unwrap_or_default();
        children
            .into_iter()
            .map(|s| {
                let last = message_data(&conn, &s.id, Some(1));
                let last = last.last();
                let (agent, description) = split_subagent_title(&s.title);
                let model = last
                    .and_then(|m| m.get("modelID"))
                    .and_then(Value::as_str)
                    .map(String::from);
                SubAgent {
                    name: agent.unwrap_or_else(|| "agent".into()),
                    description: real_title(&description).map(|d| one_line(d, 120)),
                    model,
                    running: !finished(last) && now - s.updated < SUBAGENT_QUIET_MS,
                    started_at: Some(s.created),
                    last_activity_at: s.updated,
                    id: s.id,
                }
            })
            .collect()
    }

    fn history_title(
        &self,
        agent_session_id: &str,
        _transcript: Option<&Path>,
        env: &UserEnv,
    ) -> Option<String> {
        let conn = open_db(env)?;
        let title: String = conn
            .query_row(
                "SELECT title FROM session WHERE id = ?1",
                [agent_session_id],
                |r| r.get(0),
            )
            .optional()
            .ok()??;
        real_title(&title).map(String::from)
    }

    fn usage(&self, agent_session_id: &str, env: &UserEnv) -> Option<Usage> {
        let conn = open_db(env)?;
        let messages = message_data(&conn, agent_session_id, None);
        usage_from_messages(&messages, |p, m| context_window(env, p, m))
    }

    /// OpenCode's permission dialog (1.3.3, read from its TUI code; not yet seen live) has the
    /// header "△ Permission required" and the choices "Allow once", "Allow always" and
    /// "Reject" side by side, with no selection marker, so Termlab can't offer buttons for
    /// it; Esc rejects.
    fn status_hints(&self) -> StatusHints {
        StatusHints {
            needs_input: vec!["permission required"],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SessionId;

    fn req() -> LaunchRequest {
        LaunchRequest {
            session_id: SessionId::new(),
            program: "/bin/opencode".into(),
            cwd: "/src".into(),
            model: Some("anthropic/claude-sonnet-5".into()),
            permission: PermissionPreset::AutoEdit,
            first_message: Some("--fix the tests".into()),
            agent_permission_mode: None,
            hooks: None,
        }
    }

    fn permission_env(spec: &CommandSpec) -> Value {
        let (_, v) = spec
            .env
            .iter()
            .find(|(k, _)| k == PERMISSION_VAR)
            .expect("permission variable");
        serde_json::from_str(v).unwrap()
    }

    #[test]
    fn launch_resume_and_fork_args() {
        let mut r = req();
        let spec = OpencodeAdapter.launch(&r);
        assert_eq!(
            spec.args,
            [
                "--model",
                "anthropic/claude-sonnet-5",
                "--prompt",
                "--fix the tests"
            ]
        );
        assert_eq!(spec.agent_session_id, None);
        assert_eq!(permission_env(&spec)["bash"], "ask");
        assert!(permission_env(&spec).get("edit").is_none());

        r.model = None;
        r.first_message = None;
        r.permission = PermissionPreset::FullAuto;
        let spec = OpencodeAdapter.resume("ses_abc", &r).unwrap();
        assert_eq!(spec.args, ["--session", "ses_abc"]);
        assert_eq!(spec.agent_session_id.as_deref(), Some("ses_abc"));
        assert_eq!(permission_env(&spec)["external_directory"], "allow");

        let spec = OpencodeAdapter.fork("ses_abc", &r).unwrap();
        assert_eq!(spec.args, ["--session", "ses_abc", "--fork"]);
        assert_eq!(spec.agent_session_id, None);
    }

    #[test]
    fn permission_rules_are_json() {
        for p in PermissionPreset::ALL {
            let v: Value = serde_json::from_str(OpencodeAdapter::permission_rules(*p)).unwrap();
            assert!(v.is_object());
        }
        let ask: Value = serde_json::from_str(OpencodeAdapter::permission_rules(
            PermissionPreset::AskFirst,
        ))
        .unwrap();
        assert_eq!(ask["edit"], "ask");
    }

    #[test]
    fn titles_and_subagent_names() {
        assert_eq!(real_title("New session - 2026-06-23T14:27:09.122Z"), None);
        assert_eq!(real_title("Fix the build"), Some("Fix the build"));
        assert_eq!(
            split_subagent_title("Audit non-CDN asset URLs (@explore subagent)"),
            (Some("explore".into()), "Audit non-CDN asset URLs".into())
        );
        assert_eq!(split_subagent_title("Plain"), (None, "Plain".into()));
    }

    #[test]
    fn usage_from_assistant_messages() {
        let msgs: Vec<Value> = [
            r#"{"role":"user"}"#,
            r#"{"role":"assistant","providerID":"anthropic","modelID":"claude-sonnet-5","cost":0.25,"tokens":{"input":100,"output":50,"reasoning":0,"cache":{"read":0,"write":10}}}"#,
            r#"{"role":"assistant","providerID":"anthropic","modelID":"claude-sonnet-5","cost":0.5,"tokens":{"input":20,"output":30,"reasoning":5,"cache":{"read":1000,"write":0}}}"#,
        ]
        .iter()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
        let u = usage_from_messages(&msgs, |p, m| {
            (p == "anthropic" && m == "claude-sonnet-5").then_some(200_000)
        })
        .unwrap();
        assert_eq!(u.context_tokens, 20 + 30 + 5 + 1000);
        assert_eq!(u.total_tokens, (100 + 10 + 50) + (20 + 30 + 5));
        assert_eq!(u.context_window, Some(200_000));
        assert_eq!(u.cost_usd, Some(0.75));
        assert_eq!(u.model.as_deref(), Some("anthropic/claude-sonnet-5"));
    }

    /// A database shaped like opencode 1.3.3's (only the columns Termlab reads).
    fn fixture() -> (tempfile::TempDir, UserEnv) {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".local/share/opencode");
        std::fs::create_dir_all(&dir).unwrap();
        let conn = Connection::open(dir.join("opencode.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT,
                directory TEXT NOT NULL, title TEXT NOT NULL, time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL, time_archived INTEGER);
             CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
                time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
             INSERT INTO session VALUES
                ('ses_a', 'p', NULL, '/w/api', 'Fix login', 1000, 5000, NULL),
                ('ses_b', 'p', NULL, '/w/web', 'New session - 2026-01-01T00:00:00.000Z', 2000, 6000, NULL),
                ('ses_old', 'p', NULL, '/w/api', 'Archived', 500, 600, 700),
                ('ses_c', 'p', 'ses_a', '/w/api', 'Find callers (@explore subagent)', 3000, 4000, NULL);
             INSERT INTO message VALUES
                ('m1', 'ses_c', 3001, 3001, '{\"role\":\"user\"}'),
                ('m2', 'ses_c', 3002, 4000, '{\"role\":\"assistant\",\"modelID\":\"gpt-5\",\"finish\":\"stop\",\"time\":{\"created\":3002,\"completed\":4000}}');",
        )
        .unwrap();
        let env = UserEnv::from_vars([("HOME", home.path().to_str().unwrap())]);
        (home, env)
    }

    #[test]
    fn reads_sessions_from_the_database() {
        let (_home, env) = fixture();
        let all = OpencodeAdapter.discover_all(&env);
        let got: Vec<_> = all
            .iter()
            .map(|s| (s.agent_session_id.as_str(), s.title.as_str()))
            .collect();
        assert_eq!(
            got,
            [
                ("ses_b", "Untitled OpenCode session"),
                ("ses_a", "Fix login")
            ]
        );
        assert_eq!(OpencodeAdapter.discover(Path::new("/w/api"), &env).len(), 1);
        assert_eq!(
            OpencodeAdapter
                .history_title("ses_a", None, &env)
                .as_deref(),
            Some("Fix login")
        );
        assert_eq!(OpencodeAdapter.history_title("ses_b", None, &env), None);

        let none = HashSet::new();
        assert_eq!(
            OpencodeAdapter.find_started_session(Path::new("/w/api"), 5_900, &none, &env),
            Some(("ses_a".into(), None))
        );
        let claimed: HashSet<String> = ["ses_a".to_string()].into();
        assert_eq!(
            OpencodeAdapter.find_started_session(Path::new("/w/api"), 5_900, &claimed, &env),
            None
        );

        let subs = OpencodeAdapter.subagents("ses_a", None, 0, 4_500, &env);
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0].name, "explore");
        assert_eq!(subs[0].description.as_deref(), Some("Find callers"));
        assert_eq!(subs[0].model.as_deref(), Some("gpt-5"));
        assert!(!subs[0].running);
    }

    #[test]
    fn model_suggestions_from_state() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".local/state/opencode");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("model.json"),
            r#"{"recent":[{"providerID":"openai","modelID":"gpt-5"},{"providerID":"anthropic","modelID":"claude-sonnet-5"}],
                "favorite":[{"providerID":"anthropic","modelID":"claude-sonnet-5"}]}"#,
        )
        .unwrap();
        let env = UserEnv::from_vars([("HOME", home.path().to_str().unwrap())]);
        assert_eq!(
            OpencodeAdapter.model_suggestions(&env),
            ["anthropic/claude-sonnet-5", "openai/gpt-5"]
        );
    }
}
