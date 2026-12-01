//! Aider (`aider`). Flags read from aider 0.86.2's source (not installed on the machine
//! this was written on; its last release was February 2026).
//!
//! Aider applies edits without asking and always asks before shell commands (`--yes-always`
//! declines them), which is Auto-edit and nothing else. `--message` sends a prompt and exits,
//! so it has no first message (hand-offs skip it). It keeps chat history per repository
//! (`.aider.chat.history.md`), with no session ids to resume.

use super::{AgentAdapter, CommandSpec, Installer, LaunchRequest, StatusHints};
use crate::model::{AgentId, PermissionPreset};

pub struct AiderAdapter;

impl AgentAdapter for AiderAdapter {
    fn id(&self) -> AgentId {
        AgentId::Aider
    }

    fn binary_name(&self) -> &'static str {
        "aider"
    }

    fn api_key_vars(&self) -> &'static [&'static str] {
        &["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            unix: Some("curl -LsSf https://aider.chat/install.sh | sh"),
            windows: Some("irm https://aider.chat/install.ps1 | iex"),
            url: "https://aider.chat",
            dirs: &[".local/bin"],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::PyPi("aider-chat"))
    }

    fn verified(&self) -> bool {
        false
    }

    fn permission_presets(&self) -> &'static [PermissionPreset] {
        &[PermissionPreset::AutoEdit]
    }

    fn initial_prompt(&self) -> bool {
        false
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        let mut args = Vec::new();
        if let Some(model) = req.model() {
            args.extend(["--model".into(), model.into()]);
        }
        CommandSpec::new(req, args, None)
    }

    fn status_hints(&self) -> StatusHints {
        StatusHints {
            needs_input: vec!["run shell command?", "(y)es/(n)o"],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SessionId;

    #[test]
    fn launch_args() {
        let req = LaunchRequest {
            session_id: SessionId::new(),
            program: "/bin/aider".into(),
            cwd: "/src".into(),
            model: Some("sonnet".into()),
            permission: PermissionPreset::AutoEdit,
            first_message: None,
            agent_permission_mode: None,
            hooks: None,
        };
        assert_eq!(AiderAdapter.launch(&req).args, ["--model", "sonnet"]);
    }
}
