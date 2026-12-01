//! Goose (`goose`, Block / AAIF). Flags checked against `goose --help` of 1.61.1 (not
//! installed on the machine this was written on).
//!
//! `goose session` opens the chat; with a first message, `goose run -t <msg> -s` sends it and
//! stays interactive. Approvals come from `GOOSE_MODE`: `approve` asks for every tool,
//! `smart_approve` asks for risky ones (the closest to Auto-edit), `auto` never asks (its
//! default). The model needs a provider too, so it's set in `goose configure`, not here.
//! Session ids aren't known up front, so sessions can't be resumed from Termlab yet.

use super::{AgentAdapter, CommandSpec, Installer, LaunchRequest, StatusHints};
use crate::model::{AgentId, PermissionPreset};

pub struct GooseAdapter;

impl AgentAdapter for GooseAdapter {
    fn id(&self) -> AgentId {
        AgentId::Goose
    }

    fn binary_name(&self) -> &'static str {
        "goose"
    }

    fn api_key_vars(&self) -> &'static [&'static str] {
        &["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            // CONFIGURE=false: the script would otherwise start `goose configure`, which
            // needs a terminal. Goose asks for a provider on its first run instead.
            unix: Some(
                "curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash",
            ),
            windows: None,
            url: "https://github.com/aaif-goose/goose",
            dirs: &[".local/bin"],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::GitHub("aaif-goose/goose"))
    }

    fn self_update(&self) -> Option<&'static [&'static str]> {
        Some(&["update"])
    }

    fn verified(&self) -> bool {
        false
    }

    fn model_flag(&self) -> bool {
        false
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        let args = match req.first_message() {
            Some(msg) => vec!["run".into(), "-t".into(), msg.into(), "-s".into()],
            None => vec!["session".into()],
        };
        let mode = match req.permission {
            PermissionPreset::AskFirst => "approve",
            PermissionPreset::AutoEdit => "smart_approve",
            PermissionPreset::FullAuto => "auto",
        };
        let mut spec = CommandSpec::new(req, args, None);
        spec.env.push(("GOOSE_MODE".into(), mode.into()));
        spec
    }

    fn status_hints(&self) -> StatusHints {
        StatusHints {
            needs_input: vec!["do you allow?"],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SessionId;

    #[test]
    fn launch_args_and_mode() {
        let mut req = LaunchRequest {
            session_id: SessionId::new(),
            program: "/bin/goose".into(),
            cwd: "/src".into(),
            model: None,
            permission: PermissionPreset::AskFirst,
            first_message: None,
            agent_permission_mode: None,
            hooks: None,
        };
        let spec = GooseAdapter.launch(&req);
        assert_eq!(spec.args, ["session"]);
        assert!(spec.env.contains(&("GOOSE_MODE".into(), "approve".into())));
        req.first_message = Some("tidy up".into());
        req.permission = PermissionPreset::FullAuto;
        let spec = GooseAdapter.launch(&req);
        assert_eq!(spec.args, ["run", "-t", "tidy up", "-s"]);
        assert!(spec.env.contains(&("GOOSE_MODE".into(), "auto".into())));
    }
}
