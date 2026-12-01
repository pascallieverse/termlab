//! Installs, updates and uninstalls an agent's CLI from Settings › Agents.
//!
//! Installing runs the vendor's own install command. Updating and uninstalling follow how the
//! copy Termlab runs was installed ([`Origin`]): npm, Homebrew, uv or pipx run their own
//! commands, a program a vendor script put in the home folder is updated by its own updater
//! (or the install script again) and removed as files. Whether an update is out is asked of
//! the registry the agent is published to ([`Release`]).
//!
//! A command runs in the user's login shell (as if typed in a terminal), in the
//! background: installers can take minutes, longer than an app's request may wait. The app
//! asks for progress with [`crate::Termlab::agent_installs`]. Nothing is read from the
//! terminal: an installer that asks a question gets end-of-input and fails, and its output
//! says what to do by hand.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::env::UserEnv;
use crate::model::{AgentId, Millis, now_ms};

/// Installers download a lot (npm packages, a Python environment); past this it's stuck.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Output kept for the app: the end, where the error is.
const MAX_OUTPUT: usize = 32 * 1024;

/// What a run does to the agent's CLI.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallAction {
    #[default]
    Install,
    Update,
    Uninstall,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallState {
    Running,
    Done,
    Failed,
}

/// One install, as the app shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInstall {
    pub agent: AgentId,
    #[serde(default)]
    pub action: InstallAction,
    pub command: String,
    pub state: InstallState,
    /// What the installer printed, without colours, last part only.
    pub output: String,
    pub started_at: Millis,
    pub finished_at: Option<Millis>,
}

/// The shell that runs `command`, and its arguments.
fn shell_command(env: &UserEnv, command: &str) -> (PathBuf, Vec<String>) {
    if cfg!(windows) {
        let shell = env
            .which("pwsh")
            .or_else(|| env.which("powershell"))
            .unwrap_or_else(|| PathBuf::from("powershell.exe"));
        let args = [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            command,
        ];
        return (shell, args.map(String::from).to_vec());
    }
    let shell = env
        .get("SHELL")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from("/bin/sh"));
    // Most installers are `curl … | bash`: without pipefail a failed download hands bash an
    // empty script, which "succeeds". Only for shells with that syntax (not fish, nu); the
    // subshell test first because in dash, an unknown option to `set` would end the script.
    let posix = shell
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| matches!(n, "bash" | "zsh" | "ksh" | "mksh" | "sh" | "dash"));
    let command = if posix {
        format!("(set -o pipefail) 2>/dev/null && set -o pipefail\n{command}")
    } else {
        command.to_string()
    };
    // A login shell, so the user's PATH (npm, brew, uv) is set as in their terminal.
    (shell, vec!["-l".into(), "-c".into(), command])
}

/// Runs `command` to the end, updating `run` as output arrives. Returns whether it worked.
pub(crate) fn run(env: &UserEnv, command: &str, run: &Arc<Mutex<AgentInstall>>) -> bool {
    let (program, args) = shell_command(env, command);
    tracing::info!(%command, "installing agent");
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .env_clear()
        .envs(env.vars())
        // No questions: installers that support it pick their defaults.
        .env("CI", "1")
        .env("NONINTERACTIVE", "1")
        .env("HOMEBREW_NO_AUTO_UPDATE", "1")
        .env("npm_config_yes", "true")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(home) = env.home() {
        cmd.current_dir(home);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            append(run, &format!("Couldn't start {}: {e}\n", program.display()));
            return false;
        }
    };
    let readers: Vec<_> = [
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    .map(|mut pipe| {
        let run = Arc::clone(run);
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                append(&run, &String::from_utf8_lossy(&buf[..n]));
            }
        })
    })
    .collect();
    let start = Instant::now();
    let ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    append(run, &format!("\nThe installer stopped ({status}).\n"));
                }
                break status.success();
            }
            Ok(None) if start.elapsed() > INSTALL_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                append(run, "\nThe installer took too long and was stopped.\n");
                break false;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => {
                append(run, &format!("\n{e}\n"));
                break false;
            }
        }
    };
    for r in readers {
        let _ = r.join();
    }
    if !ok {
        let out = run.lock().expect("install lock").output.clone();
        tracing::warn!(%command, output = %out, "agent install failed");
    }
    ok
}

fn append(run: &Mutex<AgentInstall>, text: &str) {
    let mut run = run.lock().expect("install lock");
    run.output.push_str(&clean(text));
    if run.output.len() > MAX_OUTPUT {
        let mut cut = run.output.len() - MAX_OUTPUT;
        while !run.output.is_char_boundary(cut) {
            cut += 1;
        }
        run.output.drain(..cut);
    }
}

/// Terminal output as plain text: colour and cursor escapes removed, and a line redrawn
/// with `\r` (progress bars) kept as its last state.
fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next() {
                // CSI: parameters, then one final byte in @..~.
                Some('[') => {
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                // OSC: up to BEL or ESC \.
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' {
                            break;
                        }
                        if c == '\u{1b}' {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\r' if chars.peek() == Some(&'\n') => {}
            '\r' => {
                // Back to the start of the line: what follows replaces it.
                let start = out.rfind('\n').map_or(0, |i| i + 1);
                out.truncate(start);
            }
            c if c.is_control() && c != '\n' && c != '\t' => {}
            c => out.push(c),
        }
    }
    out
}

impl AgentInstall {
    #[cfg(all(test, unix))]
    pub(crate) fn new(agent: AgentId, command: &str) -> Self {
        Self::of(agent, InstallAction::Install, command)
    }

    pub(crate) fn of(agent: AgentId, action: InstallAction, command: &str) -> Self {
        Self {
            agent,
            action,
            command: command.into(),
            state: InstallState::Running,
            output: String::new(),
            started_at: now_ms(),
            finished_at: None,
        }
    }
}

/// Where an agent publishes its releases, to tell whether a newer one is out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Release {
    /// An npm package (also for agents whose own installer ships the same versions).
    Npm(&'static str),
    PyPi(&'static str),
    /// A GitHub repository (`owner/name`), by its latest release's tag.
    GitHub(&'static str),
}

/// How long one registry may take to answer: a slow one shouldn't hold up Settings.
const LOOKUP_TIMEOUT_SECS: &str = "8";

impl Release {
    fn url(self) -> String {
        match self {
            Release::Npm(p) => format!("https://registry.npmjs.org/{p}/latest"),
            Release::PyPi(p) => format!("https://pypi.org/pypi/{p}/json"),
            Release::GitHub(r) => format!("https://api.github.com/repos/{r}/releases/latest"),
        }
    }

    /// The newest version, or `None` when the registry can't be reached. Only the package's
    /// name is sent.
    pub(crate) fn latest(self, env: &UserEnv) -> Option<String> {
        let curl = env
            .which(if cfg!(windows) { "curl.exe" } else { "curl" })
            .or_else(|| env.which("curl"))?;
        let out = Command::new(curl)
            .args(["-fsSL", "--max-time", LOOKUP_TIMEOUT_SECS])
            .args(["-H", "User-Agent: termlab"])
            .arg(self.url())
            .env_clear()
            .envs(env.vars())
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())?;
        self.version_in(&String::from_utf8_lossy(&out.stdout))
    }

    fn version_in(self, body: &str) -> Option<String> {
        let v: serde_json::Value = serde_json::from_str(body).ok()?;
        let version = match self {
            Release::Npm(_) => v.get("version")?,
            Release::PyPi(_) => v.get("info")?.get("version")?,
            Release::GitHub(_) => v.get("tag_name")?,
        };
        let version = version.as_str()?.trim().trim_start_matches('v');
        (!version.is_empty()).then(|| version.to_string())
    }
}

/// The newest version Homebrew's local index has of a formula or cask: what `brew upgrade`
/// would install (an npm release can be ahead of it).
pub(crate) fn homebrew_latest(env: &UserEnv, name: &str, cask: bool) -> Option<String> {
    let brew = env.which("brew")?;
    let out = Command::new(brew)
        .args([
            "info",
            "--json=v2",
            if cask { "--cask" } else { "--formula" },
            name,
        ])
        .env_clear()
        .envs(env.vars())
        .env("HOMEBREW_NO_AUTO_UPDATE", "1")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())?;
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    let version = if cask {
        v.get("casks")?.get(0)?.get("version")?
    } else {
        v.get("formulae")?.get(0)?.get("versions")?.get("stable")?
    };
    version.as_str().map(String::from)
}

/// How the copy of an agent Termlab runs was installed: what updates and removes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Origin {
    /// A global npm package, at its own prefix (there can be several).
    Npm {
        package: String,
        prefix: PathBuf,
    },
    Homebrew {
        name: String,
        cask: bool,
    },
    /// `uv tool install`: `…/uv…/tools/<name>/bin/…`.
    Uv {
        name: String,
    },
    /// `pipx install`: `…/pipx/venvs/<name>/bin/…`.
    Pipx {
        name: String,
    },
    /// Files a vendor's install script put in the home folder: the program (and the file a
    /// link points to), plus the folder its versions live in (`~/.local/share/claude`).
    Files {
        files: Vec<PathBuf>,
        dirs: Vec<PathBuf>,
    },
}

impl Origin {
    /// How `path` (the program as found, often a link) was installed. `None` for a copy
    /// outside the home folder that no known package manager owns: Termlab leaves that alone.
    pub fn find(path: &Path, binary: &str, home: Option<&Path>) -> Option<Origin> {
        if let Some(install) = crate::update::Install::find(path) {
            return Some(match install {
                crate::update::Install::Npm {
                    package, prefix, ..
                } => Origin::Npm { package, prefix },
                crate::update::Install::Homebrew { name, cask, .. } => {
                    Origin::Homebrew { name, cask }
                }
            });
        }
        let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let parts: Vec<String> = real
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        let named = |i: usize| parts.get(i + 1).filter(|n| !n.is_empty()).cloned();
        for (i, part) in parts.iter().enumerate() {
            // uv's tool folder is `~/.local/share/uv/tools` unless moved (UV_TOOL_DIR).
            if part == "tools"
                && i > 0
                && parts[i - 1].to_ascii_lowercase().contains("uv")
                && let Some(name) = named(i)
            {
                return Some(Origin::Uv { name });
            }
            if part == "venvs"
                && i > 0
                && parts[i - 1].contains("pipx")
                && let Some(name) = named(i)
            {
                return Some(Origin::Pipx { name });
            }
        }
        // Only files in the home folder, a few levels down: never the home folder itself.
        let home = home?;
        let inside = |p: &Path| {
            p.starts_with(home) && p.components().count() > home.components().count() + 1
        };
        if !inside(path) {
            return None;
        }
        let mut files = vec![path.to_path_buf()];
        let mut dirs = Vec::new();
        // A link to `~/.local/share/<binary>/versions/…`: that folder is the vendor's.
        let versions = home.join(".local").join("share").join(binary);
        if real.starts_with(&versions) && !binary.is_empty() {
            dirs.push(versions);
        } else if real != path && inside(&real) {
            files.push(real);
        }
        Some(Origin::Files { files, dirs })
    }

    /// The package manager's update command; `None` for vendor files (the agent's own
    /// updater, or its install script, does that).
    pub fn update_command(&self) -> Option<String> {
        match self {
            Origin::Npm { package, prefix } => Some(format!(
                "npm install --global --prefix {} {package}@latest",
                quote(&prefix.to_string_lossy())
            )),
            Origin::Homebrew { name, cask } => Some(format!(
                "brew upgrade{} {name}",
                if *cask { " --cask" } else { "" }
            )),
            Origin::Uv { name } => Some(format!("uv tool upgrade {name}")),
            Origin::Pipx { name } => Some(format!("pipx upgrade {name}")),
            Origin::Files { .. } => None,
        }
    }

    /// The command that removes it. Settings and history the agent keeps elsewhere stay.
    pub fn uninstall_command(&self) -> String {
        match self {
            Origin::Npm { package, prefix } => format!(
                "npm uninstall --global --prefix {} {package}",
                quote(&prefix.to_string_lossy())
            ),
            Origin::Homebrew { name, cask } => format!(
                "brew uninstall{} {name}",
                if *cask { " --cask" } else { "" }
            ),
            Origin::Uv { name } => format!("uv tool uninstall {name}"),
            Origin::Pipx { name } => format!("pipx uninstall {name}"),
            Origin::Files { files, dirs } => {
                let list = |ps: &[PathBuf]| {
                    ps.iter()
                        .map(|p| quote(&p.to_string_lossy()))
                        .collect::<Vec<_>>()
                        .join(if cfg!(windows) { ", " } else { " " })
                };
                let mut steps = Vec::new();
                if cfg!(windows) {
                    steps.push(format!("Remove-Item -Force -LiteralPath {}", list(files)));
                    if !dirs.is_empty() {
                        steps.push(format!(
                            "Remove-Item -Recurse -Force -LiteralPath {}",
                            list(dirs)
                        ));
                    }
                    steps.join("; ")
                } else {
                    steps.push(format!("rm -f {}", list(files)));
                    if !dirs.is_empty() {
                        steps.push(format!("rm -rf {}", list(dirs)));
                    }
                    steps.join(" && ")
                }
            }
        }
    }
}

/// `s` as one shell word: single-quoted (PowerShell doubles a quote, sh closes and reopens).
pub(crate) fn quote(s: &str) -> String {
    if !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "/._-+@:=~".contains(c))
    {
        return s.to_string();
    }
    if cfg!(windows) {
        format!("'{}'", s.replace('\'', "''"))
    } else {
        format!("'{}'", s.replace('\'', r"'\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_loses_colours_and_keeps_the_last_progress_state() {
        assert_eq!(
            clean("\u{1b}[32madded\u{1b}[0m 3 packages\r\n"),
            "added 3 packages\n"
        );
        assert_eq!(clean("10%\r50%\r100%\ndone\n"), "100%\ndone\n");
        assert_eq!(clean("\u{1b}]0;title\u{7}ok"), "ok");
    }

    #[cfg(unix)]
    #[test]
    fn runs_in_a_shell_and_reports_failure_with_its_output() {
        // bash, not sh: Debian's and Ubuntu's sh is a dash without pipefail, which the piped
        // case below needs (installs run in the login shell, which is rarely dash).
        let env = UserEnv::from_vars([("SHELL", "/bin/bash"), ("PATH", "/usr/bin:/bin")]);
        let ok = Arc::new(Mutex::new(AgentInstall::new(AgentId::Gemini, "x")));
        assert!(run(&env, "echo installed; echo warn >&2", &ok));
        let out = ok.lock().unwrap().output.clone();
        assert!(out.contains("installed") && out.contains("warn"), "{out}");

        let failed = Arc::new(Mutex::new(AgentInstall::new(AgentId::Gemini, "x")));
        assert!(!run(&env, "echo 'npm ERR! EACCES'; exit 3", &failed));
        let out = failed.lock().unwrap().output.clone();
        assert!(out.contains("EACCES") && out.contains("stopped"), "{out}");

        // A failed download piped into a shell is a failure, not an empty script that ran.
        let piped = Arc::new(Mutex::new(AgentInstall::new(AgentId::Gemini, "x")));
        assert!(!run(
            &env,
            "echo 'curl: (56) error' >&2; false | sh",
            &piped
        ));
    }

    #[test]
    fn registry_answers() {
        assert_eq!(
            Release::Npm("x").version_in(r#"{"name":"x","version":"1.19.6"}"#),
            Some("1.19.6".into())
        );
        assert_eq!(
            Release::PyPi("x").version_in(r#"{"info":{"version":"3.2.0"}}"#),
            Some("3.2.0".into())
        );
        assert_eq!(
            Release::GitHub("o/r").version_in(r#"{"tag_name":"v1.61.1"}"#),
            Some("1.61.1".into())
        );
        assert_eq!(Release::Npm("x").version_in("<html>rate limited"), None);
    }

    #[test]
    fn words_are_quoted_for_the_shell() {
        assert_eq!(quote("/usr/local"), "/usr/local");
        if cfg!(windows) {
            assert_eq!(quote("C:\\Program Files"), "'C:\\Program Files'");
        } else {
            assert_eq!(
                quote("/Users/a/Library/Application Support/x"),
                "'/Users/a/Library/Application Support/x'"
            );
            assert_eq!(quote("it's"), r"'it'\''s'");
        }
    }

    #[cfg(unix)]
    #[test]
    fn origins_from_where_the_program_is() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let bin = home.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();

        // A plain file from a vendor script: removed as a file; updated by its own updater.
        let goose = bin.join("goose");
        std::fs::write(&goose, "").unwrap();
        let origin = Origin::find(&goose, "goose", Some(&home)).unwrap();
        assert_eq!(
            origin,
            Origin::Files {
                files: vec![goose.clone()],
                dirs: vec![]
            }
        );
        assert_eq!(origin.update_command(), None);
        assert!(origin.uninstall_command().starts_with("rm -f "));

        // Claude Code's link into `~/.local/share/claude/versions`: that folder goes too.
        let versions = home.join(".local/share/claude/versions");
        std::fs::create_dir_all(&versions).unwrap();
        std::fs::write(versions.join("2.1.333"), "").unwrap();
        let claude = bin.join("claude");
        std::os::unix::fs::symlink(versions.join("2.1.333"), &claude).unwrap();
        let home_real = std::fs::canonicalize(&home).unwrap();
        let claude_real = home_real.join(".local/bin/claude");
        match Origin::find(&claude_real, "claude", Some(&home_real)).unwrap() {
            Origin::Files { files, dirs } => {
                assert_eq!(files, vec![claude_real.clone()]);
                assert_eq!(dirs, vec![home_real.join(".local/share/claude")]);
            }
            other => panic!("{other:?}"),
        }

        // uv, also with its tool folder moved elsewhere.
        let uv = tmp.path().join("caches/uv-share/tools/mistral-vibe/bin");
        std::fs::create_dir_all(&uv).unwrap();
        std::fs::write(uv.join("vibe"), "").unwrap();
        let vibe = bin.join("vibe");
        std::os::unix::fs::symlink(uv.join("vibe"), &vibe).unwrap();
        let origin = Origin::find(&vibe, "vibe", Some(&home)).unwrap();
        assert_eq!(
            origin,
            Origin::Uv {
                name: "mistral-vibe".into()
            }
        );
        assert_eq!(origin.uninstall_command(), "uv tool uninstall mistral-vibe");

        // Outside the home folder and no package manager's: left alone.
        let system = tmp.path().join("usr/local/bin");
        std::fs::create_dir_all(&system).unwrap();
        std::fs::write(system.join("agy"), "").unwrap();
        assert_eq!(Origin::find(&system.join("agy"), "agy", Some(&home)), None);
        // Never the home folder itself, or a file right in it.
        std::fs::write(home.join("x"), "").unwrap();
        assert_eq!(Origin::find(&home.join("x"), "x", Some(&home)), None);
    }

    #[test]
    fn npm_commands_name_their_prefix() {
        let o = Origin::Npm {
            package: "@charmland/crush".into(),
            prefix: "/Users/a/Library/Application Support/Flock/node-global/22".into(),
        };
        if !cfg!(windows) {
            assert_eq!(
                o.uninstall_command(),
                "npm uninstall --global --prefix '/Users/a/Library/Application Support/Flock/node-global/22' @charmland/crush"
            );
        }
        assert!(
            o.update_command()
                .unwrap()
                .ends_with("@charmland/crush@latest")
        );
    }
}
