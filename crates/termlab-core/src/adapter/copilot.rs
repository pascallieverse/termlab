//! GitHub Copilot CLI (`copilot`). Flags checked against `copilot --help` of 1.0.117 (not
//! installed on the machine this was written on).
//!
//! Termlab picks the session id (`--session-id`), so a session can be resumed
//! (`--resume=<id>`). Sessions live in `~/.copilot/session-state/<id>/`; their format isn't
//! read, so the Resume tab doesn't list Copilot conversations started elsewhere.

use super::{AgentAdapter, CommandSpec, Installer, LaunchRequest, StatusHints};
use crate::model::{AgentId, PermissionPreset};

pub struct CopilotAdapter;

impl CopilotAdapter {
    fn options(req: &LaunchRequest) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(model) = req.model() {
            args.extend(["--model".into(), model.into()]);
        }
        match req.permission {
            // The default asks before edits and commands.
            PermissionPreset::AskFirst => {}
            // File writes approved; shell commands still ask.
            PermissionPreset::AutoEdit => args.extend(["--allow-tool".into(), "write".into()]),
            PermissionPreset::FullAuto => args.push("--allow-all".into()),
        }
        if let Some(msg) = req.first_message() {
            args.extend(["--interactive".into(), msg.into()]);
        }
        args
    }
}

impl AgentAdapter for CopilotAdapter {
    fn id(&self) -> AgentId {
        AgentId::Copilot
    }

    fn binary_name(&self) -> &'static str {
        "copilot"
    }

    /// Bring-your-own-key; GitHub tokens only sign in (billed to the Copilot plan).
    fn api_key_vars(&self) -> &'static [&'static str] {
        &["COPILOT_PROVIDER_API_KEY"]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            unix: Some("curl -fsSL https://gh.io/copilot-install | bash"),
            windows: Some("winget install GitHub.Copilot"),
            url: "https://github.com/features/copilot/cli",
            dirs: &[".local/bin"],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::Npm("@github/copilot"))
    }

    fn verified(&self) -> bool {
        false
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
        let mut args = vec![format!("--resume={agent_session_id}")];
        args.extend(Self::options(req));
        Some(CommandSpec::new(req, args, Some(agent_session_id.into())))
    }

    fn status_hints(&self) -> StatusHints {
        StatusHints {
            // The last option of every approval prompt.
            needs_input: vec!["tell copilot what to do differently"],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SessionId;

    #[test]
    fn launch_and_resume_args() {
        let mut req = LaunchRequest {
            session_id: SessionId::new(),
            program: "/bin/copilot".into(),
            cwd: "/src".into(),
            model: Some("gpt-5.6-sol".into()),
            permission: PermissionPreset::AutoEdit,
            first_message: Some("review this".into()),
            agent_permission_mode: None,
            hooks: None,
        };
        let spec = CopilotAdapter.launch(&req);
        let id = spec.agent_session_id.clone().unwrap();
        assert_eq!(
            spec.args,
            [
                "--session-id",
                id.as_str(),
                "--model",
                "gpt-5.6-sol",
                "--allow-tool",
                "write",
                "--interactive",
                "review this"
            ]
        );
        req.model = None;
        req.first_message = None;
        req.permission = PermissionPreset::FullAuto;
        assert_eq!(
            CopilotAdapter.resume("abc", &req).unwrap().args,
            ["--resume=abc", "--allow-all"]
        );
    }
}
