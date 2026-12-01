//! Qwen Code (`qwen`), a fork of Gemini CLI. Flags checked against `qwen --help` of 0.29.1
//! (not installed on the machine this was written on).
//!
//! Its approval modes are Gemini's, spelled `auto-edit` with a hyphen. A positional prompt
//! runs once and exits, so a first message goes through `--prompt-interactive`. Chats are in
//! `~/.qwen/projects/<folder>/chats/<id>.jsonl`, not read here yet, so sessions can't be
//! resumed from Termlab.

use super::{AgentAdapter, CommandSpec, Installer, LaunchRequest, StatusHints};
use crate::model::{AgentId, PermissionPreset};

pub struct QwenAdapter;

impl AgentAdapter for QwenAdapter {
    fn id(&self) -> AgentId {
        AgentId::Qwen
    }

    fn binary_name(&self) -> &'static str {
        "qwen"
    }

    fn api_key_vars(&self) -> &'static [&'static str] {
        &[
            "DASHSCOPE_API_KEY",
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GEMINI_API_KEY",
            "OPENROUTER_API_KEY",
            "DEEPSEEK_API_KEY",
        ]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            unix: Some(
                "curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash",
            ),
            windows: Some(
                "irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex",
            ),
            url: "https://github.com/QwenLM/qwen-code",
            dirs: &[".local/bin", "AppData/Local/qwen-code/bin"],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::Npm("@qwen-code/qwen-code"))
    }

    fn verified(&self) -> bool {
        false
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        let mut args = Vec::new();
        if let Some(model) = req.model() {
            args.extend(["--model".into(), model.into()]);
        }
        let mode = match req.permission {
            PermissionPreset::AskFirst => "default",
            PermissionPreset::AutoEdit => "auto-edit",
            PermissionPreset::FullAuto => "yolo",
        };
        args.extend(["--approval-mode".into(), mode.into()]);
        if let Some(msg) = req.first_message() {
            args.extend(["--prompt-interactive".into(), msg.into()]);
        }
        CommandSpec::new(req, args, None)
    }

    fn status_hints(&self) -> StatusHints {
        StatusHints {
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

    #[test]
    fn launch_args() {
        let req = LaunchRequest {
            session_id: SessionId::new(),
            program: "/bin/qwen".into(),
            cwd: "/src".into(),
            model: Some("coder-model".into()),
            permission: PermissionPreset::AutoEdit,
            first_message: Some("explain main.rs".into()),
            agent_permission_mode: None,
            hooks: None,
        };
        assert_eq!(
            QwenAdapter.launch(&req).args,
            [
                "--model",
                "coder-model",
                "--approval-mode",
                "auto-edit",
                "--prompt-interactive",
                "explain main.rs"
            ]
        );
    }
}
