//! Cursor CLI (`cursor-agent`, also installed as `agent`). Flags checked against the help of
//! release 2026.11.22 (not installed on the machine this was written on).
//!
//! It asks before commands and file writes; `--force` runs without asking. It has no mode
//! that approves edits but still asks for commands, so Auto-edit isn't offered. Chats are
//! SQLite stores under `~/.cursor/chats/`, not read here, so sessions can't be resumed from
//! Termlab yet.

use super::{AgentAdapter, CommandSpec, Installer, LaunchRequest, StatusHints};
use crate::model::{AgentId, PermissionPreset};

pub struct CursorAdapter;

impl AgentAdapter for CursorAdapter {
    fn id(&self) -> AgentId {
        AgentId::Cursor
    }

    fn binary_name(&self) -> &'static str {
        "cursor-agent"
    }

    fn api_key_vars(&self) -> &'static [&'static str] {
        &[]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            unix: Some("curl https://cursor.com/install -fsS | bash"),
            windows: Some("irm 'https://cursor.com/install?win32=true' | iex"),
            url: "https://cursor.com/cli",
            dirs: &[".local/bin", "AppData/Local/cursor-agent"],
        })
    }

    fn self_update(&self) -> Option<&'static [&'static str]> {
        Some(&["update"])
    }

    fn verified(&self) -> bool {
        false
    }

    fn permission_presets(&self) -> &'static [PermissionPreset] {
        &[PermissionPreset::AskFirst, PermissionPreset::FullAuto]
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        let mut args = Vec::new();
        if let Some(model) = req.model() {
            args.extend(["--model".into(), model.into()]);
        }
        if req.permission == PermissionPreset::FullAuto {
            args.push("--force".into());
        }
        if let Some(msg) = req.first_message() {
            // The positional prompt starts the chat and stays interactive.
            args.push(msg.into());
        }
        CommandSpec::new(req, args, None)
    }

    fn status_hints(&self) -> StatusHints {
        StatusHints {
            needs_input: vec![
                "run this command?",
                "write to this file?",
                "waiting for approval",
            ],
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
            program: "/bin/cursor-agent".into(),
            cwd: "/src".into(),
            model: Some("gpt-5".into()),
            permission: PermissionPreset::FullAuto,
            first_message: Some("add tests".into()),
            agent_permission_mode: None,
            hooks: None,
        };
        assert_eq!(
            CursorAdapter.launch(&req).args,
            ["--model", "gpt-5", "--force", "add tests"]
        );
        req.model = None;
        req.first_message = None;
        req.permission = PermissionPreset::AskFirst;
        assert!(CursorAdapter.launch(&req).args.is_empty());
    }
}
