//! Global instructions: one text that every agent follows in every session.
//!
//! Each agent CLI reads its own user-level instructions file when a session starts
//! (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`, …). Termlab keeps the
//! text in its data folder (`global-instructions.json`) and copies it into each of those files
//! between two marker lines. Only what is between the markers is Termlab's: the rest of each
//! file is the user's (or another tool's) and is kept byte for byte. Clearing the text, or
//! turning a file off, takes the block out again.
//!
//! The text is a standing instruction: the agent follows it but it doesn't appear in the
//! conversation. Sessions started after a change pick it up; running ones keep what they read.
//!
//! Several agents can read the same file (Gemini CLI and Antigravity both read
//! `~/.gemini/GEMINI.md`), so files, not agents, are the unit: each is written once and lists
//! the agents that read it. Agents with no user-level instructions file (Aider) aren't
//! covered.

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::env::UserEnv;
use crate::model::AgentId;

pub const FILE: &str = "global-instructions.json";

/// The first line of Termlab's block. A line starting with this opens it.
const START: &str = "<!-- termlab:global-instructions";
const START_LINE: &str = "<!-- termlab:global-instructions: kept by Termlab (Settings › Agents). Edit it there: changes made here are replaced. -->";
/// The line that closes it.
const END: &str = "<!-- /termlab:global-instructions -->";

/// Saves read the settings, write them and the agents' files: one at a time in a process.
static LOCK: Mutex<()> = Mutex::new(());

/// What the user chose, as stored in the data folder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub text: String,
    /// Files (by [`Target::id`]) the user turned off: the text is kept out of them.
    #[serde(default)]
    pub off: BTreeSet<String>,
    /// When the text was last saved (ms since the epoch).
    #[serde(default)]
    pub updated_at: Option<i64>,
}

/// One instructions file and the agents that read it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    /// Stable name for the on/off choice: the first agent that reads it.
    pub id: String,
    pub path: PathBuf,
    pub agents: Vec<AgentId>,
}

/// Where a file stands against the saved text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileState {
    /// Holds the text (or, with no text or the file off, holds no block).
    InSync,
    /// Should hold the text but doesn't, or holds an older or edited copy.
    Outdated,
    /// None of its agents is installed, so Termlab leaves it alone.
    NotInstalled,
    /// Couldn't be read or written; see `error`.
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    pub id: String,
    pub path: PathBuf,
    pub agents: Vec<AgentId>,
    /// Whether the user wants the text in this file.
    pub on: bool,
    pub state: FileState,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub text: String,
    pub updated_at: Option<i64>,
    pub files: Vec<FileStatus>,
}

// ---- where each agent looks ----

fn home(env: &UserEnv) -> Option<PathBuf> {
    env.home()
}

fn var_dir(env: &UserEnv, var: &str) -> Option<PathBuf> {
    env.get(var).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// `$XDG_CONFIG_HOME`, else `~/.config` (the agents use this on every platform).
fn xdg_config(env: &UserEnv) -> Option<PathBuf> {
    var_dir(env, "XDG_CONFIG_HOME").or_else(|| home(env).map(|h| h.join(".config")))
}

/// The file Gemini CLI reads: `GEMINI.md` unless `context.fileName` in its settings names
/// another (the first, when it's a list).
fn gemini_file(dir: &Path) -> PathBuf {
    let name = std::fs::read_to_string(dir.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| {
            let f = v.get("context")?.get("fileName")?;
            f.as_str()
                .or_else(|| f.as_array()?.first()?.as_str())
                .map(String::from)
        })
        .filter(|n| !n.is_empty() && !n.contains(['/', '\\']))
        .unwrap_or_else(|| "GEMINI.md".into());
    dir.join(name)
}

/// The file `agent` reads its user-level instructions from, or `None` when it has none.
pub fn agent_file(agent: AgentId, env: &UserEnv) -> Option<PathBuf> {
    let h = home(env);
    match agent {
        AgentId::Claude => Some(
            var_dir(env, "CLAUDE_CONFIG_DIR")
                .or_else(|| h.map(|h| h.join(".claude")))?
                .join("CLAUDE.md"),
        ),
        AgentId::Codex => {
            let dir = var_dir(env, "CODEX_HOME").or_else(|| h.map(|h| h.join(".codex")))?;
            // An override file, when there is one with text in it, is read instead.
            let over = dir.join("AGENTS.override.md");
            let used = std::fs::read_to_string(&over).is_ok_and(|t| !t.trim().is_empty());
            Some(if used { over } else { dir.join("AGENTS.md") })
        }
        AgentId::Gemini => {
            let base = var_dir(env, "GEMINI_CLI_HOME").or(h)?;
            Some(gemini_file(&base.join(".gemini")))
        }
        // Antigravity reads Gemini's global rules file.
        AgentId::Antigravity => Some(gemini_file(&h?.join(".gemini"))),
        AgentId::Qwen => Some(
            var_dir(env, "QWEN_HOME")
                .or_else(|| h.map(|h| h.join(".qwen")))?
                .join("QWEN.md"),
        ),
        AgentId::Copilot => Some(
            var_dir(env, "COPILOT_HOME")
                .or_else(|| h.map(|h| h.join(".copilot")))?
                .join("copilot-instructions.md"),
        ),
        AgentId::Opencode => {
            // OpenCode reads the first of these that exists, so while it has no file of its
            // own it follows Claude Code's (unless that's turned off).
            let own = xdg_config(env)?.join("opencode").join("AGENTS.md");
            let claude_off = [
                "OPENCODE_DISABLE_CLAUDE_CODE",
                "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT",
            ]
            .iter()
            .any(|k| {
                env.get(k)
                    .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            });
            if own.exists() || claude_off {
                Some(own)
            } else {
                Some(h?.join(".claude").join("CLAUDE.md"))
            }
        }
        AgentId::Amp => Some(xdg_config(env)?.join("amp").join("AGENTS.md")),
        AgentId::Droid => Some(h?.join(".factory").join("AGENTS.md")),
        AgentId::Goose => {
            let dir = if let Some(root) = var_dir(env, "GOOSE_PATH_ROOT") {
                root.join("config")
            } else if cfg!(windows) {
                var_dir(env, "APPDATA")?
                    .join("Block")
                    .join("goose")
                    .join("config")
            } else {
                xdg_config(env)?.join("goose")
            };
            Some(dir.join(".goosehints"))
        }
        AgentId::Vibe => Some(
            var_dir(env, "VIBE_HOME")
                .or_else(|| h.map(|h| h.join(".vibe")))?
                .join("AGENTS.md"),
        ),
        AgentId::Crush => Some(
            var_dir(env, "CRUSH_GLOBAL_CONFIG")
                .or_else(|| Some(xdg_config(env)?.join("crush")))?
                .join("CRUSH.md"),
        ),
        // Its global rules: `AGENTS.md` in `$GROK_HOME`, `~/.grok` unless set.
        AgentId::Grok => Some(
            var_dir(env, "GROK_HOME")
                .or_else(|| h.map(|h| h.join(".grok")))?
                .join("AGENTS.md"),
        ),
        // Aider has no instructions file, only files listed in its own config.
        AgentId::Aider | AgentId::Shell => None,
    }
}

/// The order files are listed in. An agent that reads another's file comes after it, so a
/// shared file is named after the agent it belongs to (Gemini's, not Antigravity's).
const ORDER: &[AgentId] = &[
    AgentId::Claude,
    AgentId::Codex,
    AgentId::Gemini,
    AgentId::Antigravity,
    AgentId::Opencode,
    AgentId::Copilot,
    AgentId::Qwen,
    AgentId::Amp,
    AgentId::Droid,
    AgentId::Goose,
    AgentId::Vibe,
    AgentId::Crush,
    AgentId::Grok,
    AgentId::Aider,
];

/// Every instructions file, each listing the agents that read it.
pub fn targets(env: &UserEnv) -> Vec<Target> {
    let mut out: Vec<Target> = Vec::new();
    for &agent in ORDER {
        let Some(path) = agent_file(agent, env) else {
            continue;
        };
        match out.iter_mut().find(|t| t.path == path) {
            Some(t) => t.agents.push(agent),
            None => out.push(Target {
                id: agent.as_str().into(),
                path,
                agents: vec![agent],
            }),
        }
    }
    out
}

// ---- the block ----

fn normalize(text: &str) -> String {
    text.replace("\r\n", "\n").trim().to_string()
}

/// Where the block is: byte range covering its lines (with the closing line's newline).
/// `Err` when it was opened but never closed, so nothing past it gets swallowed.
fn find_block(content: &str) -> Result<Option<(usize, usize)>, String> {
    let mut start = None;
    let mut pos = 0;
    for line in content.split_inclusive('\n') {
        let bare = line.trim_end_matches(['\n', '\r']);
        if start.is_none() && bare.trim_start().starts_with(START) {
            start = Some(pos);
        } else if let Some(s) = start
            && bare.trim() == END
        {
            return Ok(Some((s, pos + line.len())));
        }
        pos += line.len();
    }
    match start {
        Some(_) => Err(
            "Termlab's block in this file has no closing line; fix or remove it by hand.".into(),
        ),
        None => Ok(None),
    }
}

/// The text inside the block, if there is one.
fn block_text(content: &str) -> Result<Option<String>, String> {
    Ok(find_block(content)?.map(|(s, e)| {
        let inner: Vec<&str> = content[s..e].lines().collect();
        normalize(&inner[1..inner.len().saturating_sub(1)].join("\n"))
    }))
}

fn render_block(text: &str, nl: &str) -> String {
    let body = normalize(text).replace('\n', nl);
    format!("{START_LINE}{nl}{body}{nl}{END}{nl}")
}

/// `content` with the block holding `text` (replaced where it was, else added at the end).
fn with_block(content: &str, text: &str) -> Result<String, String> {
    let nl = if content.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let block = render_block(text, nl);
    Ok(match find_block(content)? {
        Some((s, e)) => format!("{}{block}{}", &content[..s], &content[e..]),
        None if content.trim().is_empty() => block,
        None => {
            let body = content.trim_end_matches(['\n', '\r']);
            format!("{body}{nl}{nl}{block}")
        }
    })
}

/// `content` without the block, and without the blank line put before it.
fn without_block(content: &str) -> Result<String, String> {
    Ok(match find_block(content)? {
        Some((s, e)) => {
            let before = &content[..s];
            let after = &content[e..];
            let before = if after.trim().is_empty() {
                // It was at the end: drop the gap before it, keep one final newline.
                let t = before.trim_end_matches(['\n', '\r']);
                if t.is_empty() {
                    String::new()
                } else {
                    let nl = if content.contains("\r\n") {
                        "\r\n"
                    } else {
                        "\n"
                    };
                    format!("{t}{nl}")
                }
            } else {
                before.to_string()
            };
            format!(
                "{before}{}",
                if after.trim().is_empty() { "" } else { after }
            )
        }
        None => content.to_string(),
    })
}

// ---- files ----

fn read_file(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read(path) {
        Ok(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "Isn't UTF-8 text, so Termlab won't change it.".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Couldn't read it: {e}")),
    }
}

/// Writes `content` to `path`, through a symlink to the file it points at, swapped in whole
/// so a crash never leaves half a file. Empty content removes the file (a symlink is kept,
/// and the file it points at emptied).
fn write_file(path: &Path, content: &str) -> Result<(), String> {
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let linked = std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink());
    if content.is_empty() && !linked {
        return match std::fs::remove_file(&real) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("Couldn't remove it: {e}"))
            }
            _ => Ok(()),
        };
    }
    let dir = real.parent().ok_or("Has no folder")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't create its folder: {e}"))?;
    let name = real
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temp = dir.join(format!(".{name}.termlab-{}.tmp", std::process::id()));
    let perms = std::fs::metadata(&real).map(|m| m.permissions()).ok();
    let result = (|| {
        let mut f = std::fs::File::create(&temp)?;
        f.write_all(content.as_bytes())?;
        f.sync_all()?;
        if let Some(p) = perms {
            std::fs::set_permissions(&temp, p)?;
        }
        std::fs::rename(&temp, &real)
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("Couldn't write it: {e}"));
    }
    Ok(())
}

// ---- settings ----

fn settings_path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

fn load(dir: &Path) -> Result<Settings, String> {
    match std::fs::read(settings_path(dir)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("Couldn't read the global instructions ({FILE}): {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Settings::default()),
        Err(e) => Err(format!("Couldn't read the global instructions: {e}")),
    }
}

fn store(dir: &Path, s: &Settings) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    write_file(&settings_path(dir), &json)
        .map_err(|e| format!("Couldn't save the global instructions: {e}"))
}

// ---- reading and applying ----

/// Whether `target` should hold the text.
fn wanted(s: &Settings, target: &Target, installed: &[AgentId]) -> bool {
    !normalize(&s.text).is_empty()
        && !s.off.contains(&target.id)
        && target.agents.iter().any(|a| installed.contains(a))
}

fn status_of(s: &Settings, target: &Target, installed: &[AgentId]) -> FileStatus {
    let base = |state, error| FileStatus {
        id: target.id.clone(),
        path: target.path.clone(),
        agents: target.agents.clone(),
        on: !s.off.contains(&target.id),
        state,
        error,
    };
    let content = match read_file(&target.path) {
        Ok(c) => c.unwrap_or_default(),
        Err(e) => return base(FileState::Error, Some(e)),
    };
    let has = match block_text(&content) {
        Ok(b) => b,
        Err(e) => return base(FileState::Error, Some(e)),
    };
    let want = wanted(s, target, installed);
    let in_sync = if want {
        has.as_deref() == Some(normalize(&s.text).as_str())
    } else {
        has.is_none()
    };
    if !in_sync {
        base(FileState::Outdated, None)
    } else if !target.agents.iter().any(|a| installed.contains(a)) {
        base(FileState::NotInstalled, None)
    } else {
        base(FileState::InSync, None)
    }
}

/// Brings one file in line with the settings. Files of agents that aren't installed are
/// only ever cleaned up, never created or filled.
fn apply_one(s: &Settings, target: &Target, installed: &[AgentId]) -> Result<(), String> {
    let content = read_file(&target.path)?;
    let current = content.clone().unwrap_or_default();
    let next = if wanted(s, target, installed) {
        with_block(&current, &s.text)?
    } else {
        without_block(&current)?
    };
    if next == current {
        return Ok(());
    }
    if content.is_none() && next.is_empty() {
        return Ok(());
    }
    write_file(&target.path, &next)
}

fn apply_all(s: &Settings, env: &UserEnv, installed: &[AgentId]) -> Overview {
    let files = targets(env)
        .iter()
        .map(|t| match apply_one(s, t, installed) {
            Ok(()) => status_of(s, t, installed),
            Err(e) => FileStatus {
                id: t.id.clone(),
                path: t.path.clone(),
                agents: t.agents.clone(),
                on: !s.off.contains(&t.id),
                state: FileState::Error,
                error: Some(e),
            },
        })
        .collect();
    Overview {
        text: s.text.clone(),
        updated_at: s.updated_at,
        files,
    }
}

/// The saved text and where each file stands, without changing anything.
pub fn overview(dir: &Path, env: &UserEnv, installed: &[AgentId]) -> Result<Overview, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let s = load(dir)?;
    Ok(Overview {
        text: s.text.clone(),
        updated_at: s.updated_at,
        files: targets(env)
            .iter()
            .map(|t| status_of(&s, t, installed))
            .collect(),
    })
}

/// Saves the text and the files turned off, then writes every file to match.
pub fn save(
    dir: &Path,
    env: &UserEnv,
    text: String,
    off: BTreeSet<String>,
    installed: &[AgentId],
    now: i64,
) -> Result<Overview, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let old = load(dir)?;
    let s = Settings {
        updated_at: if normalize(&text) == normalize(&old.text) {
            old.updated_at
        } else {
            Some(now)
        },
        text,
        off,
    };
    if s != old {
        store(dir, &s)?;
    }
    Ok(apply_all(&s, env, installed))
}

/// Writes every file to match the saved settings: after an agent is installed, or when a
/// file was edited by hand.
pub fn apply(dir: &Path, env: &UserEnv, installed: &[AgentId]) -> Result<Overview, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let s = load(dir)?;
    Ok(apply_all(&s, env, installed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_at(home: &Path) -> UserEnv {
        UserEnv::from_vars([("HOME", home.to_string_lossy().into_owned())])
    }

    #[test]
    fn block_goes_at_the_end_and_comes_out_cleanly() {
        let user = "# Mine\n\nAlways use tabs.\n";
        let with = with_block(user, "Answer in Spanish.\n").unwrap();
        assert!(with.starts_with(user));
        assert!(with.ends_with(&format!("{START_LINE}\nAnswer in Spanish.\n{END}\n")));
        assert_eq!(
            block_text(&with).unwrap().as_deref(),
            Some("Answer in Spanish.")
        );
        // Replaced in place, not added twice.
        let again = with_block(&with, "Never push.").unwrap();
        assert_eq!(again.matches(END).count(), 1);
        assert_eq!(block_text(&again).unwrap().as_deref(), Some("Never push."));
        // Out again, the file is as it was.
        assert_eq!(without_block(&again).unwrap(), user);
        // A file that held only the block ends up empty (and is then removed).
        assert_eq!(without_block(&with_block("", "x").unwrap()).unwrap(), "");
    }

    #[test]
    fn text_after_the_block_is_kept() {
        let content = format!("top\n{START_LINE}\nold\n{END}\nbottom\n");
        assert_eq!(
            with_block(&content, "new").unwrap(),
            format!("top\n{START_LINE}\nnew\n{END}\nbottom\n")
        );
        assert_eq!(without_block(&content).unwrap(), "top\nbottom\n");
    }

    #[test]
    fn crlf_files_stay_crlf() {
        let with = with_block("a\r\nb\r\n", "one\ntwo").unwrap();
        assert_eq!(
            with,
            format!("a\r\nb\r\n\r\n{START_LINE}\r\none\r\ntwo\r\n{END}\r\n")
        );
        assert_eq!(block_text(&with).unwrap().as_deref(), Some("one\ntwo"));
        assert_eq!(without_block(&with).unwrap(), "a\r\nb\r\n");
    }

    #[test]
    fn an_unclosed_block_is_left_alone() {
        let content = format!("{START_LINE}\nhalf\nuser text\n");
        assert!(with_block(&content, "x").is_err());
        assert!(without_block(&content).is_err());
    }

    #[test]
    fn every_agent_is_placed() {
        for a in AgentId::ALL {
            assert!(
                *a == AgentId::Shell || ORDER.contains(a),
                "{a} missing from ORDER"
            );
        }
    }

    #[test]
    fn codex_reads_an_override_only_with_text_in_it() {
        let home = tempfile::tempdir().unwrap();
        let env = env_at(home.path());
        let dir = home.path().join(".codex");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("AGENTS.override.md"), " \n").unwrap();
        assert_eq!(
            agent_file(AgentId::Codex, &env),
            Some(dir.join("AGENTS.md"))
        );
        std::fs::write(dir.join("AGENTS.override.md"), "rules\n").unwrap();
        assert_eq!(
            agent_file(AgentId::Codex, &env),
            Some(dir.join("AGENTS.override.md"))
        );
    }

    #[test]
    fn shared_files_are_one_target() {
        let home = tempfile::tempdir().unwrap();
        let t = targets(&env_at(home.path()));
        let gemini = t.iter().find(|t| t.id == "gemini").unwrap();
        assert_eq!(gemini.agents, vec![AgentId::Gemini, AgentId::Antigravity]);
        assert_eq!(gemini.path, home.path().join(".gemini/GEMINI.md"));
        // OpenCode follows Claude's file while it has none of its own.
        let claude = t.iter().find(|t| t.id == "claude").unwrap();
        assert_eq!(claude.agents, vec![AgentId::Claude, AgentId::Opencode]);
        assert!(!t.iter().any(|t| t.agents.contains(&AgentId::Aider)));
        let grok = t.iter().find(|t| t.id == "grok").unwrap();
        assert_eq!(grok.path, home.path().join(".grok/AGENTS.md"));
        // With its own file, OpenCode is a target of its own.
        let own = home.path().join(".config/opencode/AGENTS.md");
        std::fs::create_dir_all(own.parent().unwrap()).unwrap();
        std::fs::write(&own, "mine\n").unwrap();
        let t = targets(&env_at(home.path()));
        let oc = t.iter().find(|t| t.id == "opencode").unwrap();
        assert_eq!(
            (oc.path.clone(), oc.agents.clone()),
            (own, vec![AgentId::Opencode])
        );
    }

    #[test]
    fn save_writes_installed_agents_files_only() {
        let home = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let env = env_at(home.path());
        let claude_md = home.path().join(".claude/CLAUDE.md");
        std::fs::create_dir_all(claude_md.parent().unwrap()).unwrap();
        std::fs::write(&claude_md, "# My rules\n").unwrap();
        let installed = [AgentId::Claude, AgentId::Codex];

        let o = save(
            data.path(),
            &env,
            "Be brief.".into(),
            BTreeSet::new(),
            &installed,
            5,
        )
        .unwrap();
        assert_eq!(o.updated_at, Some(5));
        let state = |o: &Overview, id: &str| o.files.iter().find(|f| f.id == id).unwrap().state;
        assert_eq!(state(&o, "claude"), FileState::InSync);
        assert_eq!(state(&o, "codex"), FileState::InSync);
        assert_eq!(state(&o, "gemini"), FileState::NotInstalled);
        let claude = std::fs::read_to_string(&claude_md).unwrap();
        assert!(claude.starts_with("# My rules\n\n") && claude.contains("Be brief."));
        let codex_md = home.path().join(".codex/AGENTS.md");
        assert!(
            std::fs::read_to_string(&codex_md)
                .unwrap()
                .contains("Be brief.")
        );
        assert!(!home.path().join(".gemini").exists());

        // A hand edit inside the block shows as outdated and is put back by apply.
        std::fs::write(&codex_md, with_block("", "Be long.").unwrap()).unwrap();
        assert_eq!(
            state(&overview(data.path(), &env, &installed).unwrap(), "codex"),
            FileState::Outdated
        );
        apply(data.path(), &env, &installed).unwrap();
        assert!(
            std::fs::read_to_string(&codex_md)
                .unwrap()
                .contains("Be brief.")
        );

        // Turning a file off takes the block out; a file that only held it goes.
        let off = BTreeSet::from(["codex".to_string()]);
        let o = save(data.path(), &env, "Be brief.".into(), off, &installed, 6).unwrap();
        assert_eq!(o.updated_at, Some(5), "same text keeps its time");
        assert_eq!(state(&o, "codex"), FileState::InSync);
        assert!(!codex_md.exists());

        // Clearing the text leaves the user's file as it was.
        save(
            data.path(),
            &env,
            " ".into(),
            BTreeSet::new(),
            &installed,
            7,
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&claude_md).unwrap(), "# My rules\n");
    }

    #[cfg(unix)]
    #[test]
    fn writes_through_a_symlink() {
        let home = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let shared = home.path().join("rules.md");
        std::fs::write(&shared, "shared\n").unwrap();
        let link = home.path().join(".claude/CLAUDE.md");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&shared, &link).unwrap();
        let env = env_at(home.path());
        save(
            data.path(),
            &env,
            "x".into(),
            BTreeSet::new(),
            &[AgentId::Claude],
            1,
        )
        .unwrap();
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert!(std::fs::read_to_string(&shared).unwrap().contains("x"));
    }
}
