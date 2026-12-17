//! Mistral Vibe (`vibe`). Verified against vibe 3.0.3.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use serde_json::Value;

use std::collections::HashSet;

use super::{
    AgentAdapter, CommandSpec, LaunchRequest, PastSession, PlanPoll, PlanReport, SUBAGENT_QUIET_MS,
    StatusHints, home, mtime_ms, one_line, parse_rfc3339_ms, same_dir,
};
use crate::env::UserEnv;
use crate::model::{AgentId, Millis, PermissionPreset, SubAgent, UsageWindow};

const DISCOVERY_LIMIT: usize = 40;
const DISCOVER_ALL_LIMIT: usize = 200;

fn session_root(env: &UserEnv) -> Option<PathBuf> {
    env.get("VIBE_HOME")
        .map(PathBuf::from)
        .or_else(|| home(env).map(|h| h.join(".vibe")))
        .map(|v| v.join("logs").join("session"))
}

/// The plan Mistral reports for the signed-in account, from Vibe's own cache of its
/// `whoami` lookup (`~/.vibe/whoami_cache.json`: one entry per key, each with
/// `stored_at_timestamp` and a `payload` holding `plan_name` / `plan_type`). The newest
/// entry wins. Verified against vibe 3.0.3.
pub fn vibe_plan(env: &UserEnv) -> Option<String> {
    let home = env
        .get("VIBE_HOME")
        .map(PathBuf::from)
        .or_else(|| home(env).map(|h| h.join(".vibe")))?;
    let cache: Value =
        serde_json::from_str(&std::fs::read_to_string(home.join("whoami_cache.json")).ok()?)
            .ok()?;
    let newest = cache.as_object()?.values().max_by_key(|e| {
        e.get("stored_at_timestamp")
            .and_then(Value::as_i64)
            .unwrap_or(0)
    })?;
    let payload = newest.get("payload")?;
    let name = ["plan_name", "plan_type"].iter().find_map(|key| {
        payload
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    })?;
    // "INDIVIDUAL" reads better as "Individual".
    let shouting = name.chars().all(|c| !c.is_lowercase());
    Some(if shouting {
        let lower = name.to_lowercase();
        let mut chars = lower.chars();
        match chars.next() {
            Some(first) => first.to_uppercase().chain(chars).collect(),
            None => lower,
        }
    } else {
        name.to_string()
    })
}

/// One recorded Vibe conversation.
struct VibeSession {
    id: String,
    cwd: PathBuf,
    title: Option<String>,
    started_at: Millis,
    last_activity_at: Millis,
    dir: PathBuf,
    /// `parent_session_id`: set on a session another one started.
    parent: Option<String>,
    /// `end_time` is set.
    ended: bool,
}

/// Vibe keeps conversations in two layouts (verified against vibe 3.0.3):
/// - `~/.vibe/logs/session/unified/<session_id>/meta.json` (the current store), whose
///   `meta.json` has `session_id`, `start_time`, `environment.working_directory` and a
///   generated `title`;
/// - older `~/.vibe/logs/session/session_<date>_<time>_<id>/` folders with the same
///   `meta.json` fields (no title) and a `messages.jsonl`.
///
/// Vibe only writes a conversation once it has messages.
fn read_session(dir: &Path) -> Option<VibeSession> {
    let meta_path = dir.join("meta.json");
    let meta: Value = serde_json::from_str(&std::fs::read_to_string(&meta_path).ok()?).ok()?;
    let id = meta.get("session_id")?.as_str()?.to_string();
    let cwd = PathBuf::from(
        meta.get("environment")?
            .get("working_directory")?
            .as_str()?,
    );
    let title = meta
        .get("title")
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())
        .map(String::from)
        .or_else(|| {
            // The older layout: the first user message.
            let f = std::fs::File::open(dir.join("messages.jsonl")).ok()?;
            BufReader::new(f)
                .lines()
                .map_while(Result::ok)
                .filter_map(|l| serde_json::from_str::<Value>(&l).ok())
                .find(|v| v.get("role").and_then(Value::as_str) == Some("user"))
                .and_then(|v| v.get("content")?.as_str().map(String::from))
        });
    let started_at = meta
        .get("start_time")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)
        .unwrap_or_else(|| mtime_ms(&meta_path));
    let last_activity_at = [
        mtime_ms(&meta_path),
        mtime_ms(&dir.join("CURRENT")),
        mtime_ms(&dir.join("messages.jsonl")),
        mtime_ms(dir),
    ]
    .into_iter()
    .max()
    .unwrap_or(0);
    Some(VibeSession {
        id,
        cwd,
        title,
        started_at,
        last_activity_at,
        dir: dir.to_path_buf(),
        parent: meta
            .get("parent_session_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from),
        ended: meta.get("end_time").is_some_and(|v| !v.is_null()),
    })
}

/// Every recorded conversation, newest first.
fn all_sessions(env: &UserEnv) -> Vec<VibeSession> {
    let Some(root) = session_root(env) else {
        return Vec::new();
    };
    let list = |dir: &Path| -> Vec<PathBuf> {
        std::fs::read_dir(dir)
            .map(|rd| rd.filter_map(Result::ok).map(|e| e.path()).collect())
            .unwrap_or_default()
    };
    let mut dirs = list(&root.join("unified"));
    dirs.extend(list(&root));
    let mut out: Vec<VibeSession> = dirs
        .iter()
        .filter(|d| d.join("meta.json").is_file())
        .filter_map(|d| read_session(d))
        .collect();
    out.sort_by(|a, b| b.last_activity_at.cmp(&a.last_activity_at));
    out
}

fn vibe_sessions(env: &UserEnv, folder: Option<&Path>, limit: usize) -> Vec<PastSession> {
    all_sessions(env)
        .into_iter()
        .filter(|s| folder.is_none_or(|f| same_dir(&s.cwd, f)))
        .map(|s| PastSession {
            agent: AgentId::Vibe,
            title: one_line(s.title.as_deref().unwrap_or("Untitled Vibe session"), 100),
            agent_session_id: s.id,
            cwd: s.cwd,
            last_activity_at: s.last_activity_at,
            path: s.dir,
        })
        .take(limit)
        .collect()
}

/// The sub-agents a conversation started, as Vibe 3.2 keeps them: each in its own
/// `unified/child-<hex>/` folder without a `meta.json`. Its `listing-summary.json` holds
/// `entry.session` with `id`, `parentSessionId`, `title` (often null), `preview` (the
/// task, "Task: …"), `status.type` (`idle`, `running`, `blocked` on an approval,
/// `failed`, `archived`), `createdAt` and `updatedAt` in ms, and `entry.metadata.agent_name`.
/// Verified against vibe 3.2.4.
fn child_sessions(env: &UserEnv, parent: &str, now: Millis) -> Vec<SubAgent> {
    let Some(root) = session_root(env) else {
        return Vec::new();
    };
    let Ok(dirs) = std::fs::read_dir(root.join("unified")) else {
        return Vec::new();
    };
    dirs.filter_map(Result::ok)
        .map(|e| e.path())
        // Only sub-agents: a top-level conversation has a `meta.json`.
        .filter(|d| !d.join("meta.json").exists())
        .filter_map(|d| {
            let summary_path = d.join("listing-summary.json");
            let summary: Value =
                serde_json::from_str(&std::fs::read_to_string(&summary_path).ok()?).ok()?;
            let entry = summary.get("entry")?;
            let s = entry.get("session")?;
            if s.get("parentSessionId").and_then(Value::as_str) != Some(parent) {
                return None;
            }
            let text = |v: Option<&Value>| {
                v.and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(String::from)
            };
            let task = text(s.get("preview")).map(|p| {
                let p = p.strip_prefix("Task:").map(str::trim_start).unwrap_or(&p);
                one_line(p, 200)
            });
            let name = text(s.get("title"))
                .or_else(|| text(entry.get("metadata").and_then(|m| m.get("agent_name"))))
                .map(|t| one_line(&t, 60))
                .unwrap_or_else(|| "agent".into());
            let last_activity_at = [
                s.get("updatedAt").and_then(Value::as_i64).unwrap_or(0),
                mtime_ms(&summary_path),
                mtime_ms(&d.join("CURRENT")),
            ]
            .into_iter()
            .max()
            .unwrap_or(0);
            let busy = matches!(
                s.get("status")
                    .and_then(|st| st.get("type"))
                    .and_then(Value::as_str),
                Some("running" | "blocked")
            );
            Some(SubAgent {
                id: text(s.get("id"))?,
                name,
                description: task,
                model: None,
                // A crashed Vibe leaves `running` behind; only trust it while it writes.
                running: busy && now - last_activity_at < SUBAGENT_QUIET_MS,
                started_at: s.get("createdAt").and_then(Value::as_i64),
                last_activity_at,
            })
        })
        .collect()
}

const NOT_SIGNED_IN: &str = "Not signed in. Run `vibe --setup` to connect.";

/// Whether Vibe is connected and on which plan, from its account cache alone (no usage).
fn cached_report(env: &UserEnv) -> PlanReport {
    let plan = vibe_plan(env);
    let has_key = env
        .get("MISTRAL_API_KEY")
        .is_some_and(|k| !k.trim().is_empty());
    let connected = plan.is_some() || has_key;
    PlanReport {
        windows: Vec::new(),
        at: crate::model::now_ms(),
        connected: Some(connected),
        plan,
        note: (!connected).then(|| NOT_SIGNED_IN.to_string()),
    }
}

/// `vibe-app-server`, installed next to `vibe` (also when `vibe` is a link to it).
fn app_server_path(program: &Path) -> Option<PathBuf> {
    let name = format!("vibe-app-server{}", std::env::consts::EXE_SUFFIX);
    [
        Some(program.to_path_buf()),
        std::fs::canonicalize(program).ok(),
    ]
    .into_iter()
    .flatten()
    .map(|p| p.with_file_name(&name))
    .find(|p| p.is_file())
}

/// The account as Vibe's app server sees it (`account/read`): it signs in the way Vibe
/// does (environment, `~/.vibe/.env` or the keychain) and asks Mistral's billing API.
/// The request needs a session, so a throwaway one is opened (`kind: ephemeral`: never
/// saved and never listed). The server speaks JSON-RPC, one message per line, on its
/// standard input and output; closing its input ends it. Verified against vibe 3.2.4.
fn vibe_account(server: &Path, env: &UserEnv, scratch: &Path) -> Option<Value> {
    use serde_json::json;
    use std::io::Write;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    let mut child = Command::new(server)
        // No analytics or crash reports for Termlab's lookups.
        .arg("--disable-external-monitoring")
        .current_dir(scratch)
        .env_clear()
        .envs(env.for_spawn(&[]))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let answer = (|| {
        let mut stdin = child.stdin.take()?;
        let stdout = child.stdout.take()?;
        let (tx, rx) = std::sync::mpsc::channel::<Value>();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(v) = serde_json::from_str::<Value>(&line)
                    && tx.send(v).is_err()
                {
                    break;
                }
            }
        });
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut send = |msg: Value| -> Option<()> {
            let mut line = serde_json::to_vec(&msg).ok()?;
            line.push(b'\n');
            stdin.write_all(&line).ok()?;
            stdin.flush().ok()
        };
        // The result of request `id`, skipping the notifications in between.
        let result = |id: i64| loop {
            let left = deadline.checked_duration_since(Instant::now())?;
            let v = rx.recv_timeout(left).ok()?;
            if v.get("id").and_then(Value::as_i64) == Some(id) {
                return v.get("result").cloned();
            }
        };
        send(
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "clientInfo": {"name": "termlab", "title": "Termlab", "version": env!("CARGO_PKG_VERSION")},
            }}),
        )?;
        result(1)?;
        send(json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}))?;
        send(
            json!({"jsonrpc": "2.0", "id": 2, "method": "session/start", "params": {
                "kind": "ephemeral",
                "agentConfig": {"cwd": scratch},
            }}),
        )?;
        let started = result(2)?;
        let session = started.pointer("/state/session/id")?.as_str()?;
        send(
            json!({"jsonrpc": "2.0", "id": 3, "method": "account/read", "params": {
                "sessionId": session,
            }}),
        )?;
        result(3)?.get("account").cloned()
        // Dropping `stdin` here ends the server.
    })();
    let deadline = Instant::now() + Duration::from_secs(5);
    while matches!(child.try_wait(), Ok(None)) {
        if Instant::now() > deadline {
            let _ = child.kill();
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.wait();
    answer
}

/// A report from the app server's account view: `status` (`ready`, `missing_key`,
/// `unauthorized`, `unavailable`), `plan.title` ("Pro") and `budget` (`usagePercentage`
/// of the monthly allowance, `resetAt`). The budget is missing on an API plan, for an
/// organization member without permission to see usage, and on self-hosted platforms.
/// None while Mistral can't be reached, so the last numbers stay.
fn account_report(account: &Value, env: &UserEnv) -> Option<PlanReport> {
    let status = account.get("status").and_then(Value::as_str);
    if status == Some("unavailable") {
        return None;
    }
    let connected = !matches!(status, Some("missing_key" | "unauthorized"));
    let plan = account
        .get("plan")
        .and_then(|p| ["title", "name"].iter().find_map(|k| p.get(k)?.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| vibe_plan(env));
    let windows = account
        .get("budget")
        .and_then(|b| {
            Some(UsageWindow {
                id: "month".into(),
                label: Some("Current month".into()),
                used_percentage: b.get("usagePercentage")?.as_f64()?.max(0.0),
                resets_at: b
                    .get("resetAt")
                    .and_then(Value::as_str)
                    .and_then(parse_rfc3339_ms),
            })
        })
        .into_iter()
        .collect();
    let note = match status {
        Some("missing_key") => Some(NOT_SIGNED_IN.to_string()),
        Some("unauthorized") => {
            Some("Mistral refused the API key. Run `vibe --setup` to connect again.".to_string())
        }
        _ => None,
    };
    Some(PlanReport {
        windows,
        at: crate::model::now_ms(),
        connected: Some(connected),
        plan: connected.then_some(plan).flatten(),
        note,
    })
}

pub struct VibeAdapter;

impl VibeAdapter {
    /// Built-in agent profiles: `ask` asks before every tool call, `accept-edits` lets
    /// file edits through, `auto-approve` approves everything.
    fn agent_profile(p: PermissionPreset) -> &'static str {
        match p {
            PermissionPreset::AskFirst => "ask",
            PermissionPreset::AutoEdit => "accept-edits",
            PermissionPreset::FullAuto => "auto-approve",
        }
    }
}

impl AgentAdapter for VibeAdapter {
    fn id(&self) -> AgentId {
        AgentId::Vibe
    }

    fn binary_name(&self) -> &'static str {
        "vibe"
    }

    fn install(&self) -> Option<super::Installer> {
        Some(super::Installer {
            unix: Some("curl -LsSf https://mistral.ai/vibe/install.sh | bash"),
            windows: Some("uv tool install mistral-vibe"),
            url: "https://docs.mistral.ai/vibe/code/overview",
            dirs: &[".local/bin"],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::PyPi("mistral-vibe"))
    }

    fn api_key_vars(&self) -> &'static [&'static str] {
        &["MISTRAL_API_KEY"]
    }

    /// Vibe has no model flag: the model is `active_model` in `~/.vibe/config.toml`,
    /// which Termlab doesn't edit.
    fn model_flag(&self) -> bool {
        false
    }

    fn can_resume(&self) -> bool {
        true
    }

    /// `--resume <SESSION_ID>`; ids come from Vibe's session logs.
    fn resume(&self, agent_session_id: &str, req: &LaunchRequest) -> Option<CommandSpec> {
        let mut spec = self.launch(req);
        spec.args
            .splice(0..0, ["--resume".to_string(), agent_session_id.to_string()]);
        spec.agent_session_id = Some(agent_session_id.into());
        Some(spec)
    }

    fn discover(&self, folder: &Path, env: &UserEnv) -> Vec<PastSession> {
        vibe_sessions(env, Some(folder), DISCOVERY_LIMIT)
    }

    fn discover_all(&self, env: &UserEnv) -> Vec<PastSession> {
        vibe_sessions(env, None, DISCOVER_ALL_LIMIT)
    }

    /// Vibe picks its own session id; it's the newest conversation started in `folder`
    /// since the Termlab session began (Vibe writes it once the first message is sent).
    fn find_started_session(
        &self,
        folder: &Path,
        since: Millis,
        claimed: &HashSet<String>,
        env: &UserEnv,
    ) -> Option<(String, Option<PathBuf>)> {
        all_sessions(env)
            .into_iter()
            .filter(|s| s.started_at >= since - 5_000 && !claimed.contains(&s.id))
            .find(|s| same_dir(&s.cwd, folder))
            .map(|s| (s.id, None))
    }

    fn plan_usage_poll(&self) -> Option<PlanPoll> {
        // Asking starts Vibe's app server (a Python process, ~2 s); the monthly budget
        // moves slowly.
        Some(PlanPoll {
            every_ms: 5 * 60 * 1000,
            only_while_live: true,
        })
    }

    /// The plan and how much of its monthly Vibe Code budget is used, as Vibe's app server
    /// reports it (what Vibe's own footer shows). A Vibe without that server (before 3.2)
    /// gets only whether it's connected and its plan, from Vibe's account cache.
    fn plan_usage(&self, program: &Path, env: &UserEnv, scratch: &Path) -> Option<PlanReport> {
        match app_server_path(program) {
            Some(server) => account_report(&vibe_account(&server, env, scratch)?, env),
            None => Some(cached_report(env)),
        }
    }
    /// Sub-agents of this conversation: Vibe 3.2's `child-…` sessions (see
    /// [`child_sessions`]), else sessions whose `meta.json` names this one as
    /// `parent_session_id` (vibe 3.0.3's format; no real example was available to check).
    fn subagents(
        &self,
        agent_session_id: &str,
        _transcript: Option<&Path>,
        _since: Millis,
        now: Millis,
        env: &UserEnv,
    ) -> Vec<SubAgent> {
        let mut list = child_sessions(env, agent_session_id, now);
        let known: HashSet<String> = list.iter().map(|s| s.id.clone()).collect();
        list.extend(
            all_sessions(env)
                .into_iter()
                .filter(|s| s.parent.as_deref() == Some(agent_session_id))
                .filter(|s| !known.contains(&s.id))
                .map(|s| SubAgent {
                    name: s
                        .title
                        .map(|t| one_line(&t, 60))
                        .unwrap_or_else(|| "agent".into()),
                    description: None,
                    model: None,
                    running: !s.ended && now - s.last_activity_at < SUBAGENT_QUIET_MS,
                    started_at: Some(s.started_at),
                    last_activity_at: s.last_activity_at,
                    id: s.id,
                }),
        );
        list.sort_by_key(|s| s.started_at);
        list
    }

    /// Vibe's generated title, from the conversation's `meta.json`.
    fn history_title(
        &self,
        agent_session_id: &str,
        _transcript: Option<&Path>,
        env: &UserEnv,
    ) -> Option<String> {
        let dir = session_root(env)?.join("unified").join(agent_session_id);
        read_session(&dir)?.title
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        let mut args = vec![
            "--agent".to_string(),
            Self::agent_profile(req.permission).into(),
        ];
        if let Some(msg) = req.first_message() {
            if msg.starts_with('-') {
                args.push("--".into());
            }
            args.push(msg.into());
        }
        CommandSpec::new(req, args, None)
    }

    /// Vibe's approval dialog is recognised from its option list; its footer reads
    /// "↑↓/jk navigate  Enter select  Esc reject". Bare words like "approve" must not be hints:
    /// the idle prompt's mode label reads "auto approve".
    fn status_hints(&self) -> StatusHints {
        StatusHints {
            needs_input: vec!["enter select  esc reject"],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SessionId;

    #[test]
    fn reads_the_plan_from_the_whoami_cache() {
        let home = tempfile::tempdir().unwrap();
        let env = UserEnv::from_vars([("HOME", home.path().to_str().unwrap())]);
        assert_eq!(vibe_plan(&env), None);
        let report = VibeAdapter
            .plan_usage(Path::new("vibe"), &env, home.path())
            .unwrap();
        assert_eq!(report.connected, Some(false));

        std::fs::create_dir_all(home.path().join(".vibe")).unwrap();
        // Shaped like vibe 3.0.3's cache: the newest entry is the current account.
        std::fs::write(
            home.path().join(".vibe/whoami_cache.json"),
            r#"{"aaa":{"format":2,"stored_at_timestamp":100,"payload":{"plan_type":"chat","plan_name":"FREE"}},
                "bbb":{"format":2,"stored_at_timestamp":200,"payload":{"plan_type":"chat","plan_name":"INDIVIDUAL"}}}"#,
        )
        .unwrap();
        assert_eq!(vibe_plan(&env).as_deref(), Some("Individual"));
        let report = VibeAdapter
            .plan_usage(Path::new("vibe"), &env, home.path())
            .unwrap();
        assert_eq!(report.connected, Some(true));
        assert!(report.windows.is_empty());
        assert_eq!(report.note, None);
    }

    #[test]
    fn reads_the_monthly_budget_from_the_account_view() {
        let env = UserEnv::from_vars([("HOME", "/nonexistent")]);
        // Shaped like vibe 3.2.4's `account/read` answer.
        let account: Value = serde_json::from_str(
            r#"{"status":"ready","plan":{"kind":"chat","name":"INDIVIDUAL","title":"Pro"},
                "planOffer":null,"rateLimitAction":null,
                "budget":{"usagePercentage":4.08,"resetAt":"2027-01-01T00:00:00Z","paygEnabled":false}}"#,
        )
        .unwrap();
        let report = account_report(&account, &env).unwrap();
        assert_eq!(report.connected, Some(true));
        assert_eq!(report.plan.as_deref(), Some("Pro"));
        assert_eq!(report.note, None);
        assert_eq!(report.windows.len(), 1);
        let w = &report.windows[0];
        assert_eq!(w.id, "month");
        assert_eq!(w.used_percentage, 4.08);
        assert_eq!(w.resets_at, parse_rfc3339_ms("2027-01-01T00:00:00Z"));

        // No budget (an API plan, or no permission to see usage): the plan alone.
        let account: Value = serde_json::from_str(
            r#"{"status":"ready","plan":{"kind":"api","name":"Scale"},"budget":null}"#,
        )
        .unwrap();
        let report = account_report(&account, &env).unwrap();
        assert!(report.windows.is_empty());
        assert_eq!(report.plan.as_deref(), Some("Scale"));

        let missing: Value = serde_json::from_str(r#"{"status":"missing_key"}"#).unwrap();
        let report = account_report(&missing, &env).unwrap();
        assert_eq!(report.connected, Some(false));
        assert_eq!(report.note.as_deref(), Some(NOT_SIGNED_IN));

        // Mistral unreachable: no report, so the last numbers stay.
        let down: Value = serde_json::from_str(r#"{"status":"unavailable"}"#).unwrap();
        assert!(account_report(&down, &env).is_none());
    }

    /// Asks the installed Vibe for real: `cargo test -p termlab-core vibe_live -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn vibe_live_account() {
        let env = UserEnv::from_vars(std::env::vars());
        let program = which::which("vibe").expect("vibe installed");
        let scratch = tempfile::tempdir().unwrap();
        let report = VibeAdapter
            .plan_usage(&program, &env, scratch.path())
            .expect("an answer");
        println!("{report:?}");
        assert!(!report.windows.is_empty());
    }

    #[test]
    fn finds_vibe_3_2_sub_agents() {
        let home = tempfile::tempdir().unwrap();
        let unified = home.path().join(".vibe/logs/session/unified");
        let now = crate::model::now_ms();
        // The parent conversation has a meta.json; its sub-agents only a listing summary.
        let parent = unified.join("bcb2d97c");
        std::fs::create_dir_all(&parent).unwrap();
        std::fs::write(
            parent.join("meta.json"),
            r#"{"session_id":"bcb2d97c","environment":{"working_directory":"/w"}}"#,
        )
        .unwrap();
        for (id, parent_id, status, preview) in [
            (
                "child-aa",
                "bcb2d97c",
                "idle",
                "Task: Inventory the backend",
            ),
            (
                "child-bb",
                "bcb2d97c",
                "running",
                "You are writing the new crate",
            ),
            ("child-cc", "other", "running", "Task: not ours"),
        ] {
            let d = unified.join(id);
            std::fs::create_dir_all(&d).unwrap();
            // Shaped like vibe 3.2.4's listing-summary.json.
            std::fs::write(
                d.join("listing-summary.json"),
                serde_json::json!({"summary_version": 1, "entry": {
                    "session_id": id,
                    "session": {"id": id, "rootSessionId": parent_id, "parentSessionId": parent_id,
                        "title": null, "preview": preview, "status": {"type": status},
                        "createdAt": now - 60_000, "updatedAt": now - 1_000},
                    "metadata": {"agent_name": null, "parent_session_id": parent_id},
                }})
                .to_string(),
            )
            .unwrap();
        }
        let env = UserEnv::from_vars([("HOME", home.path().to_str().unwrap())]);
        let mut subs = VibeAdapter.subagents("bcb2d97c", None, 0, now, &env);
        subs.sort_by(|a, b| a.id.cmp(&b.id));
        let got: Vec<_> = subs
            .iter()
            .map(|s| (s.id.as_str(), s.description.as_deref(), s.running))
            .collect();
        assert_eq!(
            got,
            [
                ("child-aa", Some("Inventory the backend"), false),
                ("child-bb", Some("You are writing the new crate"), true),
            ]
        );
        // Sub-agents aren't conversations of their own in the history.
        assert_eq!(VibeAdapter.discover_all(&env).len(), 1);
    }

    #[test]
    fn launch_args() {
        let req = LaunchRequest {
            session_id: SessionId::new(),
            program: "/bin/vibe".into(),
            cwd: "/src".into(),
            model: Some("ignored".into()),
            permission: PermissionPreset::AutoEdit,
            first_message: Some("dark mode".into()),
            agent_permission_mode: None,
            hooks: None,
        };
        assert_eq!(
            VibeAdapter.launch(&req).args,
            ["--agent", "accept-edits", "dark mode"]
        );
        assert_eq!(
            VibeAdapter.resume("930605ce", &req).unwrap().args,
            [
                "--resume",
                "930605ce",
                "--agent",
                "accept-edits",
                "dark mode"
            ]
        );
    }

    #[test]
    fn discovers_session_logs() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join(".vibe/logs/session");
        for (dir, id, cwd, msg) in [
            (
                "session_20260302_082202_930605ce",
                "930605ce-08f1",
                "/w/aitest",
                "Hi",
            ),
            (
                "session_20260310_090000_aaaabbbb",
                "aaaabbbb-0000",
                "/w/other",
                "Add dark mode",
            ),
        ] {
            let d = root.join(dir);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(
                d.join("meta.json"),
                format!(r#"{{"session_id":"{id}","environment":{{"working_directory":"{cwd}"}}}}"#),
            )
            .unwrap();
            std::fs::write(
                d.join("messages.jsonl"),
                format!("{{\"role\":\"user\",\"content\":\"{msg}\"}}\n{{\"role\":\"assistant\",\"content\":\"ok\"}}\n"),
            )
            .unwrap();
        }
        let env = UserEnv::from_vars([("HOME", home.path().to_str().unwrap())]);
        let all = VibeAdapter.discover_all(&env);
        let got: Vec<_> = all
            .iter()
            .map(|s| (s.agent_session_id.as_str(), s.title.as_str()))
            .collect();
        assert_eq!(
            got,
            [("aaaabbbb-0000", "Add dark mode"), ("930605ce-08f1", "Hi")]
        );
        assert_eq!(VibeAdapter.discover(Path::new("/w/aitest"), &env).len(), 1);
    }
}
