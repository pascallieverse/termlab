//! Gemini CLI (`gemini`). Verified against gemini 0.68.0.
//!
//! Termlab picks the session id itself (`--session-id`), so a session can always be resumed.
//! Conversations are JSONL files under `~/.gemini/tmp/<project slug>/chats/`, named
//! `session-<UTC start>-<first 8 of the id>.jsonl`. The slug's folder holds `.project_root`
//! (the project's absolute path). Line 1 is a header (`sessionId`, `startTime`,
//! `lastUpdated`); then messages (`type`, `content: [{text}]`) and `{"$set": {…}}` patches
//! (`lastUpdated`, `summary`). Sub-agent chats sit in `chats/<parent id>/`, not read here.
//!
//! Google moved free and AI Pro/Ultra use to Antigravity CLI (June 2026); Gemini CLI remains
//! for Code Assist licences and API keys.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{
    AgentAdapter, CommandSpec, Installer, LaunchRequest, PastSession, StatusHints, home, mtime_ms,
    one_line, parse_rfc3339_ms, same_dir,
};
use crate::env::UserEnv;
use crate::model::{AgentId, Millis, PermissionPreset};

const DISCOVERY_LIMIT: usize = 40;
const DISCOVER_ALL_LIMIT: usize = 200;

fn tmp_root(env: &UserEnv) -> Option<PathBuf> {
    home(env).map(|h| h.join(".gemini").join("tmp"))
}

struct Chat {
    id: String,
    cwd: PathBuf,
    title: Option<String>,
    last_activity_at: Millis,
    path: PathBuf,
}

/// A user message Gemini wrote itself (the context it sends first) or a command.
fn is_real_prompt(text: &str) -> bool {
    let t = text.trim_start();
    !t.is_empty()
        && !t.starts_with("<session_context>")
        && !t.starts_with('/')
        && !t.starts_with('?')
}

fn user_text(line: &Value) -> Option<String> {
    if line.get("type")?.as_str()? != "user" {
        return None;
    }
    let text = match line.get("content")? {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(" "),
        _ => return None,
    };
    is_real_prompt(&text).then_some(text)
}

/// One conversation file. `None` when it isn't one, or has no prompt of the user's yet
/// (only Gemini's own context, or sign-in messages).
fn read_chat(path: &Path, cwd: &Path) -> Option<Chat> {
    let file = std::fs::File::open(path).ok()?;
    let mut lines = BufReader::new(file).lines();
    let header: Value = serde_json::from_str(&lines.next()?.ok()?).ok()?;
    let id = header.get("sessionId")?.as_str()?.to_string();
    let mut updated = header
        .get("lastUpdated")
        .and_then(Value::as_str)
        .map(String::from);
    let mut summary = None;
    let mut first_prompt = None;
    for line in lines.map_while(Result::ok) {
        // Only patches and user messages matter; skip the rest without parsing.
        let patch = line.starts_with("{\"$set\"");
        if !patch && (first_prompt.is_some() || !line.contains("\"type\":\"user\"")) {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(set) = v.get("$set") {
            if let Some(u) = set.get("lastUpdated").and_then(Value::as_str) {
                updated = Some(u.into());
            }
            if let Some(s) = set
                .get("summary")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                summary = Some(s.to_string());
            }
        } else if first_prompt.is_none() {
            first_prompt = user_text(&v);
        }
    }
    let title = summary.or(first_prompt)?;
    let last_activity_at = updated
        .as_deref()
        .and_then(parse_rfc3339_ms)
        .unwrap_or(0)
        .max(mtime_ms(path));
    Some(Chat {
        id,
        cwd: cwd.to_path_buf(),
        title: Some(title),
        last_activity_at,
        path: path.to_path_buf(),
    })
}

/// The project folders Gemini has chats for: (project path, its chats folder).
fn projects(env: &UserEnv) -> Vec<(PathBuf, PathBuf)> {
    let Some(root) = tmp_root(env) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|e| {
            let dir = e.path();
            let project = std::fs::read_to_string(dir.join(".project_root")).ok()?;
            let chats = dir.join("chats");
            chats
                .is_dir()
                .then(|| (PathBuf::from(project.trim()), chats))
        })
        .collect()
}

/// Conversation files, newest first: `(project, file, modified)`.
fn chat_files(env: &UserEnv, folder: Option<&Path>) -> Vec<(PathBuf, PathBuf, Millis)> {
    let mut files: Vec<_> = projects(env)
        .into_iter()
        .filter(|(project, _)| folder.is_none_or(|f| same_dir(project, f)))
        .flat_map(|(project, chats)| {
            std::fs::read_dir(chats)
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.extension().is_some_and(|x| x == "jsonl")
                        && p.file_name()
                            .is_some_and(|n| n.to_string_lossy().starts_with("session-"))
                })
                .map(move |p| (project.clone(), p.clone(), mtime_ms(&p)))
                .collect::<Vec<_>>()
        })
        .collect();
    files.sort_by_key(|(_, _, m)| std::cmp::Reverse(*m));
    files
}

fn sessions(env: &UserEnv, folder: Option<&Path>, limit: usize) -> Vec<PastSession> {
    chat_files(env, folder)
        .into_iter()
        .filter_map(|(project, path, _)| read_chat(&path, &project))
        .take(limit)
        .map(|c| PastSession {
            agent: AgentId::Gemini,
            title: one_line(c.title.as_deref().unwrap_or("Untitled Gemini session"), 100),
            agent_session_id: c.id,
            cwd: c.cwd,
            last_activity_at: c.last_activity_at,
            path: c.path,
        })
        .collect()
}

/// The file of conversation `id`: its name ends with the id's first 8 characters.
fn chat_file(env: &UserEnv, id: &str) -> Option<(PathBuf, PathBuf)> {
    let short = id.get(..8)?;
    let suffix = format!("-{short}.jsonl");
    chat_files(env, None)
        .into_iter()
        .filter(|(_, p, _)| p.to_string_lossy().ends_with(&suffix))
        .find(|(project, p, _)| read_chat(p, project).is_some_and(|c| c.id == id))
        .map(|(project, p, _)| (project, p))
}

pub struct GeminiAdapter;

impl GeminiAdapter {
    fn options(req: &LaunchRequest) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(model) = req.model() {
            args.extend(["--model".into(), model.into()]);
        }
        let mode = match req.permission {
            PermissionPreset::AskFirst => "default",
            PermissionPreset::AutoEdit => "auto_edit",
            PermissionPreset::FullAuto => "yolo",
        };
        args.extend(["--approval-mode".into(), mode.into()]);
        if let Some(msg) = req.first_message() {
            // `-i` runs the prompt and stays interactive (`-p` would exit after it).
            args.extend(["--prompt-interactive".into(), msg.into()]);
        }
        args
    }
}

impl AgentAdapter for GeminiAdapter {
    fn id(&self) -> AgentId {
        AgentId::Gemini
    }

    fn binary_name(&self) -> &'static str {
        "gemini"
    }

    fn api_key_vars(&self) -> &'static [&'static str] {
        &["GEMINI_API_KEY", "GOOGLE_API_KEY"]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            unix: Some("npm install -g @google/gemini-cli"),
            windows: Some("npm install -g @google/gemini-cli"),
            url: "https://geminicli.com",
            dirs: &[],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::Npm("@google/gemini-cli"))
    }

    fn can_resume(&self) -> bool {
        true
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        let id = uuid::Uuid::new_v4().to_string();
        let mut args = vec!["--session-id".to_string(), id.clone()];
        args.extend(Self::options(req));
        CommandSpec::new(req, args, Some(id))
    }

    fn resume(&self, agent_session_id: &str, req: &LaunchRequest) -> Option<CommandSpec> {
        let mut args = vec!["--resume".to_string(), agent_session_id.into()];
        args.extend(Self::options(req));
        Some(CommandSpec::new(req, args, Some(agent_session_id.into())))
    }

    fn discover(&self, folder: &Path, env: &UserEnv) -> Vec<PastSession> {
        sessions(env, Some(folder), DISCOVERY_LIMIT)
    }

    fn discover_all(&self, env: &UserEnv) -> Vec<PastSession> {
        sessions(env, None, DISCOVER_ALL_LIMIT)
    }

    fn history_title(
        &self,
        agent_session_id: &str,
        _transcript: Option<&Path>,
        env: &UserEnv,
    ) -> Option<String> {
        let (project, path) = chat_file(env, agent_session_id)?;
        read_chat(&path, &project)?.title
    }

    fn status_hints(&self) -> StatusHints {
        StatusHints {
            // From gemini 0.68.0's approval dialogs (shell, edits, MCP and other tools).
            needs_input: vec![
                "allow execution of",
                "apply this change?",
                "waiting for user confirmation",
            ],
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
            program: "/bin/gemini".into(),
            cwd: "/src".into(),
            model: Some("gemini-2.5-pro".into()),
            permission: PermissionPreset::AutoEdit,
            first_message: Some("fix the tests".into()),
            agent_permission_mode: None,
            hooks: None,
        }
    }

    #[test]
    fn launch_fixes_the_session_id_and_resume_uses_it() {
        let spec = GeminiAdapter.launch(&req());
        let id = spec.agent_session_id.clone().unwrap();
        assert_eq!(
            spec.args,
            [
                "--session-id",
                id.as_str(),
                "--model",
                "gemini-2.5-pro",
                "--approval-mode",
                "auto_edit",
                "--prompt-interactive",
                "fix the tests"
            ]
        );
        let mut r = req();
        r.model = None;
        r.first_message = None;
        r.permission = PermissionPreset::FullAuto;
        assert_eq!(
            GeminiAdapter.resume("abc", &r).unwrap().args,
            ["--resume", "abc", "--approval-mode", "yolo"]
        );
    }

    #[test]
    fn reads_conversations_and_skips_ones_without_a_prompt() {
        let home = tempfile::tempdir().unwrap();
        let env = UserEnv::from_vars([("HOME", home.path().to_str().unwrap())]);
        let project = home.path().join("tmp").join("api");
        let slug = home.path().join(".gemini/tmp/api");
        std::fs::create_dir_all(slug.join("chats")).unwrap();
        std::fs::write(
            slug.join(".project_root"),
            format!("{}\n", project.display()),
        )
        .unwrap();
        let id = "9bdd086b-9ce2-4780-a99a-a27a6b00050e";
        std::fs::write(
            slug.join("chats/session-2026-11-12T14-26-9bdd086b.jsonl"),
            [
                r#"{"sessionId":"9bdd086b-9ce2-4780-a99a-a27a6b00050e","projectHash":"x","startTime":"2026-11-12T14:26:16.118Z","lastUpdated":"2026-11-12T14:26:16.118Z","kind":"main"}"#,
                r#"{"id":"a","timestamp":"2026-11-12T14:26:16.118Z","type":"user","content":[{"text":"<session_context>\nThis is the Gemini CLI."}]}"#,
                r#"{"id":"b","timestamp":"2026-11-12T14:27:00.000Z","type":"user","content":[{"text":"/auth"}]}"#,
                r#"{"id":"c","timestamp":"2026-11-12T14:28:00.000Z","type":"user","content":[{"text":"Add retries to the billing client"}]}"#,
                r#"{"$set":{"lastUpdated":"2026-11-12T15:00:00.000Z"}}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        // Only sign-in, no prompt: not offered.
        std::fs::write(
            slug.join("chats/session-2026-11-13T09-00-11111111.jsonl"),
            r#"{"sessionId":"11111111-0000-0000-0000-000000000000","startTime":"2026-11-13T09:00:00.000Z","lastUpdated":"2026-11-13T09:00:00.000Z","kind":"main"}
{"id":"a","type":"info","content":"Waiting for authentication..."}"#,
        )
        .unwrap();

        let found = GeminiAdapter.discover(&project, &env);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].agent_session_id, id);
        assert_eq!(found[0].title, "Add retries to the billing client");
        assert_eq!(found[0].cwd, project);
        assert!(found[0].last_activity_at >= parse_rfc3339_ms("2026-11-12T15:00:00.000Z").unwrap());
        assert!(
            GeminiAdapter
                .discover(Path::new("/elsewhere"), &env)
                .is_empty()
        );
        assert_eq!(GeminiAdapter.discover_all(&env).len(), 1);
        assert_eq!(
            GeminiAdapter.history_title(id, None, &env).as_deref(),
            Some("Add retries to the billing client")
        );
        assert_eq!(GeminiAdapter.history_title("22222222-x", None, &env), None);
    }
}
