//! Amp (`amp`, Sourcegraph). Flags checked against the help of the 2026-11-30 release (not
//! installed on the machine this was written on).
//!
//! Amp doesn't ask before running tools (its permission settings are deprecated), so only
//! Full auto is offered: Termlab won't start it under a preset it can't honour. A first
//! message can only be piped in on stdin, which a terminal session can't do, so hand-offs
//! skip Amp. Threads are stored by Amp's service (`T-<uuid>` ids), not read here.

use super::{AgentAdapter, CommandSpec, Installer, LaunchRequest, StatusHints};
use crate::model::{AgentId, PermissionPreset};

pub struct AmpAdapter;

impl AgentAdapter for AmpAdapter {
    fn id(&self) -> AgentId {
        AgentId::Amp
    }

    fn binary_name(&self) -> &'static str {
        "amp"
    }

    /// `AMP_API_KEY` is an Amp access token, still billed as Amp credits.
    fn api_key_vars(&self) -> &'static [&'static str] {
        &[]
    }

    fn install(&self) -> Option<Installer> {
        Some(Installer {
            unix: Some("curl -fsSL https://ampcode.com/install.sh | bash"),
            windows: None,
            url: "https://ampcode.com",
            dirs: &[".amp/bin", ".local/bin"],
        })
    }

    fn release(&self) -> Option<super::Release> {
        Some(super::Release::Npm("@ampcode/cli"))
    }

    fn self_update(&self) -> Option<&'static [&'static str]> {
        Some(&["update"])
    }

    fn verified(&self) -> bool {
        false
    }

    fn permission_presets(&self) -> &'static [PermissionPreset] {
        &[PermissionPreset::FullAuto]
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
            needs_input: vec!["approval required"],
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
            program: "/bin/amp".into(),
            cwd: "/src".into(),
            model: Some("openai/gpt-6-astra".into()),
            permission: PermissionPreset::FullAuto,
            first_message: Some("ignored: Amp takes it on stdin only".into()),
            agent_permission_mode: None,
            hooks: None,
        };
        assert_eq!(
            AmpAdapter.launch(&req).args,
            ["--model", "openai/gpt-6-astra"]
        );
    }
}
