//! Registers Termlab's MCP server (`termlabd mcp`) with the agents that can use it, so they
//! can start and manage other agents as sub-agents (Settings › Sub-agents).
//!
//! Each agent's own CLI adds and removes it (`claude mcp add --scope user`, `codex mcp add`,
//! `gemini mcp add --scope user`), so their config files are never edited here; whether it is
//! registered is read from those files.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::env::UserEnv;
use crate::error::{CoreError, Result};
use crate::model::AgentId;

/// The name the server is registered under (its tools show as `mcp__termlab__…`).
pub const SERVER_NAME: &str = "termlab";
const RUN_TIMEOUT: Duration = Duration::from_secs(30);

/// The agents Termlab can register its MCP server with.
pub const CLIENTS: &[AgentId] = &[AgentId::Claude, AgentId::Codex, AgentId::Gemini];

/// One agent's registration, for Settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpClient {
    pub agent: AgentId,
    pub installed: bool,
    /// The server is in the agent's user-wide MCP configuration.
    pub registered: bool,
    /// The command it's registered with, when it can be read.
    pub registered_command: Option<String>,
    /// It's registered with a different program than this Termlab's (an older install, a
    /// development build): adding it again points it here.
    pub outdated: bool,
}

/// What Settings shows: the server's command, and each agent's registration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSetup {
    /// The program and arguments that run the server, for other MCP clients.
    pub command: Vec<String>,
    pub clients: Vec<McpClient>,
}

/// The arguments that add the server with `agent`'s CLI.
pub fn add_args(agent: AgentId, server: &Path) -> Option<Vec<String>> {
    let server = server.to_string_lossy().into_owned();
    let args: Vec<&str> = match agent {
        AgentId::Claude => vec![
            "mcp",
            "add",
            "--scope",
            "user",
            SERVER_NAME,
            "--",
            &server,
            "mcp",
        ],
        AgentId::Codex => vec!["mcp", "add", SERVER_NAME, "--", &server, "mcp"],
        AgentId::Gemini => vec!["mcp", "add", "--scope", "user", SERVER_NAME, &server, "mcp"],
        _ => return None,
    };
    Some(args.into_iter().map(String::from).collect())
}

/// The arguments that remove it again.
pub fn remove_args(agent: AgentId) -> Option<Vec<String>> {
    let args: &[&str] = match agent {
        AgentId::Claude => &["mcp", "remove", "--scope", "user", SERVER_NAME],
        AgentId::Codex => &["mcp", "remove", SERVER_NAME],
        AgentId::Gemini => &["mcp", "remove", "--scope", "user", SERVER_NAME],
        _ => return None,
    };
    Some(args.iter().map(|s| s.to_string()).collect())
}

/// The command `agent` has the server registered with (program first), from its config.
pub fn registered_command(agent: AgentId, env: &UserEnv) -> Option<Vec<String>> {
    let home = env.home()?;
    match agent {
        AgentId::Claude => json_server(&home.join(".claude.json"), "mcpServers"),
        AgentId::Gemini => json_server(&home.join(".gemini").join("settings.json"), "mcpServers"),
        AgentId::Codex => {
            let dir = env
                .get("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"));
            toml_server(&std::fs::read_to_string(dir.join("config.toml")).ok()?)
        }
        _ => None,
    }
}

/// `{ "<key>": { "termlab": { "command": …, "args": [ … ] } } }`
fn json_server(path: &Path, key: &str) -> Option<Vec<String>> {
    let v: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let entry = v.get(key)?.get(SERVER_NAME)?;
    let mut cmd = vec![entry.get("command")?.as_str()?.to_string()];
    cmd.extend(
        entry
            .get("args")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|a| a.as_str().map(str::to_owned)),
    );
    Some(cmd)
}

/// The `[mcp_servers.termlab]` table of Codex's config.toml: its `command` and `args` (as
/// `codex mcp add` writes them: basic strings, args on one line).
fn toml_server(text: &str) -> Option<Vec<String>> {
    let header = format!("[mcp_servers.{SERVER_NAME}]");
    let mut lines = text.lines().skip_while(|l| l.trim() != header).skip(1);
    let mut command = None;
    let mut args = Vec::new();
    for line in lines.by_ref() {
        let line = line.trim();
        if line.starts_with('[') {
            break;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match key.trim() {
            "command" => command = toml_strings(value).into_iter().next(),
            "args" => args = toml_strings(value),
            _ => {}
        }
    }
    let mut cmd = vec![command?];
    cmd.extend(args);
    Some(cmd)
}

/// The basic (double-quoted) strings in a TOML value, unescaped.
fn toml_strings(value: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c != '"' {
            continue;
        }
        let mut s = String::new();
        while let Some(c) = chars.next() {
            match c {
                '"' => break,
                '\\' => match chars.next() {
                    Some('n') => s.push('\n'),
                    Some('t') => s.push('\t'),
                    Some(other) => s.push(other),
                    None => {}
                },
                c => s.push(c),
            }
        }
        out.push(s);
    }
    out
}

/// One agent's registration. `program` is its CLI, when installed.
pub fn client(agent: AgentId, program: Option<&Path>, server: &Path, env: &UserEnv) -> McpClient {
    let registered = registered_command(agent, env);
    let outdated = registered
        .as_ref()
        .is_some_and(|cmd| cmd.first().map(PathBuf::from).as_deref() != Some(server));
    McpClient {
        agent,
        installed: program.is_some(),
        registered: registered.is_some(),
        registered_command: registered.map(|c| {
            c.iter()
                .map(|a| crate::install::quote(a))
                .collect::<Vec<_>>()
                .join(" ")
        }),
        outdated,
    }
}

/// Adds (`on`) or removes the server with `agent`'s CLI at `program`.
pub fn set_registered(
    agent: AgentId,
    program: &Path,
    server: &Path,
    on: bool,
    env: &UserEnv,
) -> Result<()> {
    let unsupported = || {
        CoreError::InvalidInput(format!(
            "{} can't be set up from Termlab",
            agent.display_name()
        ))
    };
    // Adding over an existing entry fails in some CLIs: replace it.
    if registered_command(agent, env).is_some() {
        run(program, &remove_args(agent).ok_or_else(unsupported)?, env)?;
    }
    if on {
        run(
            program,
            &add_args(agent, server).ok_or_else(unsupported)?,
            env,
        )?;
    }
    Ok(())
}

fn run(program: &Path, args: &[String], env: &UserEnv) -> Result<()> {
    let home = env.home().unwrap_or_else(|| PathBuf::from("/"));
    let mut child = Command::new(program)
        .args(args)
        .current_dir(home)
        .env_clear()
        .envs(env.vars())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stderr = child.stderr.take();
    let mut stdout = child.stdout.take();
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(e) = stderr.as_mut() {
            let _ = e.read_to_string(&mut s);
        }
        if let Some(o) = stdout.as_mut() {
            let _ = o.read_to_string(&mut s);
        }
        s
    });
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if start.elapsed() > RUN_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            return Err(CoreError::InvalidInput(format!(
                "{} didn't finish",
                program.display()
            )));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let output = err_thread.join().unwrap_or_default();
    if status.success() {
        return Ok(());
    }
    let detail = output.trim();
    Err(CoreError::InvalidInput(if detail.is_empty() {
        format!("{} failed ({status})", program.display())
    } else {
        crate::adapter::one_line(detail, 400)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_registration_from_each_config() {
        let home = tempfile::tempdir().unwrap();
        let env = UserEnv::from_vars([("HOME", home.path().to_str().unwrap())]);
        assert!(registered_command(AgentId::Claude, &env).is_none());

        std::fs::write(
            home.path().join(".claude.json"),
            r#"{"mcpServers":{"termlab":{"type":"stdio","command":"/Apps/termlabd","args":["mcp"]}}}"#,
        )
        .unwrap();
        assert_eq!(
            registered_command(AgentId::Claude, &env).unwrap(),
            ["/Apps/termlabd", "mcp"]
        );

        std::fs::create_dir_all(home.path().join(".codex")).unwrap();
        std::fs::write(
            home.path().join(".codex/config.toml"),
            "model = \"gpt-5\"\n\n[mcp_servers.other]\ncommand = \"x\"\n\n[mcp_servers.termlab]\ncommand = \"/Apps/term lab/termlabd\"\nargs = [\"mcp\"]\n\n[profiles.a]\nargs = [\"no\"]\n",
        )
        .unwrap();
        assert_eq!(
            registered_command(AgentId::Codex, &env).unwrap(),
            ["/Apps/term lab/termlabd", "mcp"]
        );

        let c = client(AgentId::Claude, None, Path::new("/Other/termlabd"), &env);
        assert!(c.registered && c.outdated && !c.installed);
    }

    #[test]
    fn each_cli_gets_its_own_arguments() {
        let server = Path::new("/Apps/termlabd");
        assert_eq!(
            add_args(AgentId::Claude, server).unwrap(),
            [
                "mcp",
                "add",
                "--scope",
                "user",
                "termlab",
                "--",
                "/Apps/termlabd",
                "mcp"
            ]
        );
        assert_eq!(
            add_args(AgentId::Gemini, server).unwrap(),
            [
                "mcp",
                "add",
                "--scope",
                "user",
                "termlab",
                "/Apps/termlabd",
                "mcp"
            ]
        );
        assert!(add_args(AgentId::Opencode, server).is_none());
    }
}
