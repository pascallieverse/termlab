//! Factory's Droid (`droid`). Flags checked against `droid --help` of 1.23.0 (not installed
//! on the machine this was written on).
//!
//! The interactive app has no model flag (only `droid exec` does): the model is chosen
//! inside it. Autonomy: none by default (asks), `--auto low` edits files, `--auto high` runs
//! commands too. Session ids aren't known up front and its session files aren't read yet,
//! so sessions can't be resumed from Termlab.

use super::{AgentAdapter, CommandSpec, Installer, LaunchRequest, StatusHints};
use crate::model::{AgentId, PermissionPreset};

pub struct DroidAdapter;

impl AgentAdapter for DroidAdapter {
    fn id(&self) -> AgentId {
        AgentId::Droid
    }

    fn binary_name(&self) -> &'static str {
        "droid"
    }

    /// `FACTORY_API_KEY` is a Factory key, billed by Factory.
    fn api_key_vars(&self) -> &'static [&'static str] {
        &[]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            unix: Some("curl -fsSL https://app.factory.ai/cli | sh"),
            windows: Some("irm https://app.factory.ai/cli/windows | iex"),
            url: "https://factory.ai",
            dirs: &[".local/bin", "bin"],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::Npm("droid"))
    }

    fn verified(&self) -> bool {
        false
    }

    fn model_flag(&self) -> bool {
        false
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        let mut args = Vec::new();
        match req.permission {
            PermissionPreset::AskFirst => {}
            PermissionPreset::AutoEdit => args.extend(["--auto".into(), "low".into()]),
            PermissionPreset::FullAuto => args.extend(["--auto".into(), "high".into()]),
        }
        if let Some(msg) = req.first_message() {
            args.push(msg.into());
        }
        CommandSpec::new(req, args, None)
    }

    fn status_hints(&self) -> StatusHints {
        StatusHints {
            needs_input: vec!["waiting for approval"],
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
            program: "/bin/droid".into(),
            cwd: "/src".into(),
            model: Some("ignored".into()),
            permission: PermissionPreset::AutoEdit,
            first_message: Some("fix lint".into()),
            agent_permission_mode: None,
            hooks: None,
        };
        assert_eq!(
            DroidAdapter.launch(&req).args,
            ["--auto", "low", "fix lint"]
        );
        req.permission = PermissionPreset::AskFirst;
        req.first_message = None;
        assert!(DroidAdapter.launch(&req).args.is_empty());
    }
}
