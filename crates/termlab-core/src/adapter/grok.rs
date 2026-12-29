//! Grok Build (`grok`), SpaceXAI's terminal agent. It took the place of the Cursor CLI
//! (`cursor-agent`) in December 2026: the "unified" build is the Grok terminal interface on
//! Cursor's agent harness, and its installer links `agent` and `cursor-agent` to the same
//! program. Flags are from its documentation (docs.grok.com/build, read 2026-12-29) and the
//! user guide in github.com/xai-org/grok-build; it isn't installed on the machine this was
//! written on.
//!
//! Its flags follow Claude Code's. Termlab picks the session id (`--session-id`, which only
//! makes a new session), so a session can be resumed (`--resume <id>`) and forked
//! (`--resume <id> --fork-session --session-id <new id>`). Started bare, the terminal
//! interface is in its "auto" mode, where a classifier approves what it finds safe, so Ask
//! first names `--permission-mode default` to get a prompt for every edit and command.
//!
//! Its approval prompt lists "Always allow on all sessions" (highlighted first by default),
//! "Allow once", an always-allow for the one command, and "Reject".
//!
//! Sessions are in `~/.grok/sessions/<url-encoded folder>/<id>/` (`summary.json`,
//! `updates.jsonl`). They aren't read here yet, so the Resume tab doesn't list Grok
//! conversations started elsewhere.

use super::{AgentAdapter, CommandSpec, Installer, LaunchRequest, StatusHints};
use crate::model::{AgentId, PermissionPreset};

pub struct GrokAdapter;

impl GrokAdapter {
    fn options(req: &LaunchRequest, args: &mut Vec<String>) {
        if let Some(model) = req.model() {
            args.extend(["--model".into(), model.into()]);
        }
        match req.permission {
            PermissionPreset::AskFirst => {
                args.extend(["--permission-mode".into(), "default".into()]);
            }
            // File edits approved; shell commands still ask.
            PermissionPreset::AutoEdit => {
                args.extend(["--permission-mode".into(), "acceptEdits".into()]);
            }
            PermissionPreset::FullAuto => args.push("--always-approve".into()),
        }
        if let Some(msg) = req.first_message() {
            // The positional prompt is the first turn; the session stays interactive.
            if msg.starts_with('-') {
                args.push("--".into());
            }
            args.push(msg.into());
        }
    }
}

impl AgentAdapter for GrokAdapter {
    fn id(&self) -> AgentId {
        AgentId::Grok
    }

    fn binary_name(&self) -> &'static str {
        "grok"
    }

    /// Without it, Grok bills the grok.com sign-in.
    fn api_key_vars(&self) -> &'static [&'static str] {
        &["XAI_API_KEY"]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            unix: Some("curl -fsSL https://x.ai/cli/unified/install.sh | bash"),
            windows: Some("irm https://x.ai/cli/unified/install.ps1 | iex"),
            url: "https://docs.grok.com/build/overview",
            dirs: &[".local/bin", ".grok/bin"],
        })
    }

    fn self_update(&self) -> Option<&'static [&'static str]> {
        Some(&["update"])
    }

    fn verified(&self) -> bool {
        false
    }

    fn can_resume(&self) -> bool {
        true
    }

    fn can_fork(&self) -> bool {
        true
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        // Termlab's own id, so the session can be resumed without reading Grok's files.
        let id = req.session_id.to_string();
        let mut args = vec!["--session-id".into(), id.clone()];
        Self::options(req, &mut args);
        CommandSpec::new(req, args, Some(id))
    }

    fn resume(&self, agent_session_id: &str, req: &LaunchRequest) -> Option<CommandSpec> {
        let mut args = vec!["--resume".into(), agent_session_id.into()];
        Self::options(req, &mut args);
        Some(CommandSpec::new(req, args, Some(agent_session_id.into())))
    }

    /// With `--fork-session`, `--session-id` names the copy.
    fn fork(&self, agent_session_id: &str, req: &LaunchRequest) -> Option<CommandSpec> {
        let id = req.session_id.to_string();
        let mut args = vec![
            "--resume".into(),
            agent_session_id.into(),
            "--fork-session".into(),
            "--session-id".into(),
            id.clone(),
        ];
        Self::options(req, &mut args);
        Some(CommandSpec::new(req, args, Some(id)))
    }

    fn status_hints(&self) -> StatusHints {
        StatusHints {
            // Rows of every approval prompt.
            needs_input: vec!["allow once", "always allow on all sessions"],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SessionId;

    fn request(permission: PermissionPreset) -> LaunchRequest {
        LaunchRequest {
            session_id: SessionId::new(),
            program: "/bin/grok".into(),
            cwd: "/src".into(),
            model: Some("grok-4.7".into()),
            permission,
            first_message: Some("add tests".into()),
            agent_permission_mode: None,
            hooks: None,
        }
    }

    #[test]
    fn launch_args() {
        let mut req = request(PermissionPreset::FullAuto);
        let id = req.session_id.to_string();
        let spec = GrokAdapter.launch(&req);
        assert_eq!(
            spec.args,
            [
                "--session-id",
                &id,
                "--model",
                "grok-4.7",
                "--always-approve",
                "add tests"
            ]
        );
        assert_eq!(spec.agent_session_id.as_deref(), Some(id.as_str()));

        // Bare, Grok starts in its auto mode: Ask first has to say so.
        req.model = None;
        req.first_message = Some("--help me".into());
        req.permission = PermissionPreset::AskFirst;
        assert_eq!(
            GrokAdapter.launch(&req).args,
            [
                "--session-id",
                &id,
                "--permission-mode",
                "default",
                "--",
                "--help me"
            ]
        );
    }

    #[test]
    fn resume_and_fork_args() {
        let mut req = request(PermissionPreset::AutoEdit);
        req.model = None;
        req.first_message = None;
        let resumed = GrokAdapter.resume("0198-old", &req).unwrap();
        assert_eq!(
            resumed.args,
            ["--resume", "0198-old", "--permission-mode", "acceptEdits"]
        );
        assert_eq!(resumed.agent_session_id.as_deref(), Some("0198-old"));

        let id = req.session_id.to_string();
        let forked = GrokAdapter.fork("0198-old", &req).unwrap();
        assert_eq!(
            forked.args,
            [
                "--resume",
                "0198-old",
                "--fork-session",
                "--session-id",
                &id,
                "--permission-mode",
                "acceptEdits"
            ]
        );
        assert_eq!(forked.agent_session_id.as_deref(), Some(id.as_str()));
    }
}
