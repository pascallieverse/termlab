//! Crush (`crush`, Charm). Flags checked against `crush --help` of 0.104.0 (not installed on
//! the machine this was written on).
//!
//! The interactive app takes no model or first message (only `crush run`, which exits): both
//! are chosen inside it, so hand-offs skip Crush. It asks before edits and commands; `-y`
//! approves everything except dangerous commands. Auto-edit exists only as a config file
//! rule, so it isn't offered. Crush shares one background server per folder: two sessions
//! in the same folder share a workspace.

use super::{AgentAdapter, CommandSpec, Installer, LaunchRequest, StatusHints};
use crate::model::{AgentId, PermissionPreset};

pub struct CrushAdapter;

impl AgentAdapter for CrushAdapter {
    fn id(&self) -> AgentId {
        AgentId::Crush
    }

    fn binary_name(&self) -> &'static str {
        "crush"
    }

    fn api_key_vars(&self) -> &'static [&'static str] {
        &[
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "GEMINI_API_KEY",
            "OPENROUTER_API_KEY",
        ]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            unix: Some("npm install -g @charmland/crush"),
            windows: Some("winget install charmbracelet.crush"),
            url: "https://github.com/charmbracelet/crush",
            dirs: &["go/bin"],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::Npm("@charmland/crush"))
    }

    fn verified(&self) -> bool {
        false
    }

    fn model_flag(&self) -> bool {
        false
    }

    fn permission_presets(&self) -> &'static [PermissionPreset] {
        &[PermissionPreset::AskFirst, PermissionPreset::FullAuto]
    }

    fn initial_prompt(&self) -> bool {
        false
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        let args = if req.permission == PermissionPreset::FullAuto {
            vec!["-y".to_string()]
        } else {
            Vec::new()
        };
        CommandSpec::new(req, args, None)
    }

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

    #[test]
    fn launch_args() {
        let mut req = LaunchRequest {
            session_id: SessionId::new(),
            program: "/bin/crush".into(),
            cwd: "/src".into(),
            model: None,
            permission: PermissionPreset::FullAuto,
            first_message: None,
            agent_permission_mode: None,
            hooks: None,
        };
        assert_eq!(CrushAdapter.launch(&req).args, ["-y"]);
        req.permission = PermissionPreset::AskFirst;
        assert!(CrushAdapter.launch(&req).args.is_empty());
    }
}
