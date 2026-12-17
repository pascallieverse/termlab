//! Antigravity CLI (`agy`), Google's successor to Gemini CLI. Verified against agy 1.5.6
//! (quota: 1.5.32).
//!
//! Hooks are read only from `~/.gemini/config/hooks.json` (shared with the Antigravity
//! desktop app) or `.agents/hooks.json` in the project, and `--settings` doesn't carry them.
//! Termlab won't edit either, so status comes from the screen heuristics.

use std::path::Path;

use serde_json::Value;

use super::{
    AgentAdapter, CommandSpec, LaunchRequest, PlanPoll, PlanReport, StatusHints, parse_rfc3339_ms,
    run_capture,
};
use crate::env::UserEnv;
use crate::model::{AgentId, PermissionPreset, UsageWindow};

pub struct AntigravityAdapter;

impl AntigravityAdapter {
    fn options(req: &LaunchRequest) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(model) = req.model() {
            args.extend(["--model".into(), model.into()]);
        }
        match req.permission {
            // The default asks for every tool permission.
            PermissionPreset::AskFirst => {}
            PermissionPreset::AutoEdit => args.extend(["--mode".into(), "accept-edits".into()]),
            PermissionPreset::FullAuto => args.push("--dangerously-skip-permissions".into()),
        }
        if let Some(msg) = req.first_message() {
            // `-i` runs an initial prompt and stays interactive.
            args.extend(["--prompt-interactive".into(), msg.into()]);
        }
        args
    }
}

/// What `agy models` says about the account. Signed out, it answers "Please sign in to view
/// available models"; signed in, it lists them. For an `agy` without `agy usage`.
fn account_report(models_output: &str) -> PlanReport {
    let signed_out = models_output.to_lowercase().contains("sign in");
    PlanReport {
        windows: Vec::new(),
        at: crate::model::now_ms(),
        connected: Some(!signed_out),
        plan: None,
        note: Some(if signed_out {
            "Not signed in. Start Antigravity once and sign in to connect.".to_string()
        } else {
            "Signed in. This version of Antigravity doesn't report its quota; update it to see usage.".to_string()
        }),
    }
}

/// The quota from `agy usage --json` (agy 1.5.32): `{"status": "SUCCESS", "command": {"name":
/// "usage", "data": {"groups": [{"name": "Gemini Models", "buckets": [{"id": "gemini-weekly",
/// "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0,
/// "reset_time": "…Z"}]}]}}}`. Models in a group share its limits. A weekly bucket becomes
/// `seven_day` ("Current week"), named after its group when there is more than one; other
/// windows keep agy's names. None when agy didn't answer with a quota.
fn usage_report(output: &str) -> Option<PlanReport> {
    // stderr follows stdout in `output`: take the line holding the answer.
    let answer: Value = output
        .lines()
        .filter(|l| l.trim_start().starts_with('{'))
        .find_map(|l| serde_json::from_str(l).ok())?;
    if answer.get("status").and_then(Value::as_str) != Some("SUCCESS") {
        return None;
    }
    let groups = answer.pointer("/command/data/groups")?.as_array()?;
    let buckets: Vec<(&str, &Value)> = groups
        .iter()
        .flat_map(|g| {
            let name = g.get("name").and_then(Value::as_str).unwrap_or("Models");
            g.get("buckets")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(move |b| (name, b))
        })
        .collect();
    let several = buckets.len() > 1;
    let windows: Vec<UsageWindow> = buckets
        .into_iter()
        .filter_map(|(group, b)| {
            let remaining = b.get("remaining_fraction")?.as_f64()?;
            let window = b.get("window").and_then(Value::as_str).unwrap_or("");
            let (id, label) = match (window, several) {
                ("weekly", false) => ("seven_day".to_string(), None),
                ("weekly", true) => (
                    format!("seven_day:{group}"),
                    Some(format!("Current week ({group})")),
                ),
                _ => {
                    let bucket = b.get("id").and_then(Value::as_str).unwrap_or(window);
                    let name = b.get("name").and_then(Value::as_str).unwrap_or(window);
                    (
                        format!("{bucket}:{group}"),
                        Some(format!("{group}: {name}")),
                    )
                }
            };
            Some(UsageWindow {
                id,
                label,
                used_percentage: ((1.0 - remaining) * 100.0).clamp(0.0, 100.0),
                resets_at: b
                    .get("reset_time")
                    .and_then(Value::as_str)
                    .and_then(parse_rfc3339_ms),
            })
        })
        .collect();
    (!windows.is_empty()).then(|| PlanReport {
        windows,
        at: crate::model::now_ms(),
        connected: Some(true),
        plan: None,
        note: None,
    })
}

impl AgentAdapter for AntigravityAdapter {
    fn id(&self) -> AgentId {
        AgentId::Antigravity
    }

    fn plan_usage_poll(&self) -> Option<PlanPoll> {
        // `agy usage` asks Google (~2.5 s): only while a session runs, or when the user asks.
        Some(PlanPoll {
            every_ms: 5 * 60 * 1000,
            only_while_live: true,
        })
    }

    /// The quota from `agy usage`; when that gives none (signed out, or an older agy),
    /// whether it's signed in, from `agy models`.
    fn plan_usage(&self, program: &Path, env: &UserEnv, _scratch: &Path) -> Option<PlanReport> {
        run_capture(program, &["usage", "--json"], env)
            .and_then(|out| usage_report(&out))
            .or_else(|| run_capture(program, &["models"], env).map(|out| account_report(&out)))
    }

    fn binary_name(&self) -> &'static str {
        "agy"
    }

    fn install(&self) -> Option<super::Installer> {
        Some(super::Installer {
            unix: Some("curl -fsSL https://antigravity.google/cli/install.sh | bash"),
            windows: Some("irm https://antigravity.google/cli/install.ps1 | iex"),
            url: "https://antigravity.google/docs",
            dirs: &[".local/bin", "AppData/Local/agy/bin"],
        })
    }

    fn self_update(&self) -> Option<&'static [&'static str]> {
        Some(&["update"])
    }

    fn api_key_vars(&self) -> &'static [&'static str] {
        &["GEMINI_API_KEY", "GOOGLE_API_KEY"]
    }

    fn can_resume(&self) -> bool {
        true
    }

    fn launch(&self, req: &LaunchRequest) -> CommandSpec {
        CommandSpec::new(req, Self::options(req), None)
    }

    /// `--conversation <ID>` resumes a previous conversation.
    fn resume(&self, agent_session_id: &str, req: &LaunchRequest) -> Option<CommandSpec> {
        let mut args = vec!["--conversation".into(), agent_session_id.into()];
        args.extend(Self::options(req));
        Some(CommandSpec::new(req, args, Some(agent_session_id.into())))
    }

    fn status_hints(&self) -> StatusHints {
        StatusHints {
            // Unverified against a live prompt; only a full question, not bare words that
            // could appear in mode labels or ordinary output.
            needs_input: vec!["do you want to proceed?"],
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn tells_signed_in_from_signed_out() {
        // What agy 1.5.6 prints when signed out.
        let out = "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n";
        let report = super::account_report(out);
        assert_eq!(report.connected, Some(false));
        assert!(report.note.unwrap().starts_with("Not signed in"));
        let report =
            super::account_report("Fetching available models...\ngemini-3-pro\ngemini-3-flash\n");
        assert_eq!(report.connected, Some(true));
    }

    use super::*;
    use crate::model::SessionId;

    #[test]
    fn reads_the_quota_from_agy_usage() {
        // What agy 1.5.32 printed, with the weekly limit used up.
        let out = r#"{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-23T12:42:16Z\n","command":{"name":"usage","data":{"description":"…","groups":[{"name":"Gemini Models","description":"Models within this group: Gemini 4 Hydrogen","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"…","window":"weekly","remaining_fraction":0,"reset_time":"2026-12-23T12:42:16Z"}]}]}}}"#;
        let report = usage_report(out).unwrap();
        assert_eq!(report.connected, Some(true));
        assert_eq!(report.note, None);
        assert_eq!(
            report.windows,
            [UsageWindow {
                id: "seven_day".into(),
                label: None,
                used_percentage: 100.0,
                resets_at: parse_rfc3339_ms("2026-12-23T12:42:16Z"),
            }]
        );

        // Several groups: each week is named after its group.
        let out = r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[
            {"name":"Gemini Models","buckets":[{"id":"g","window":"weekly","remaining_fraction":0.75}]},
            {"name":"Claude Models","buckets":[{"id":"c","window":"weekly","remaining_fraction":0.5}]}]}}}"#
            .replace('\n', "");
        let report = usage_report(&out).unwrap();
        let got: Vec<_> = report
            .windows
            .iter()
            .map(|w| (w.id.as_str(), w.label.as_deref(), w.used_percentage))
            .collect();
        assert_eq!(
            got,
            [
                (
                    "seven_day:Gemini Models",
                    Some("Current week (Gemini Models)"),
                    25.0
                ),
                (
                    "seven_day:Claude Models",
                    Some("Current week (Claude Models)"),
                    50.0
                ),
            ]
        );

        // An agy without `usage`, or signed out: no quota, so `agy models` decides.
        assert!(usage_report("Error: unknown command \"usage\"").is_none());
        assert!(usage_report(r#"{"status":"ERROR","error":"Please sign in"}"#).is_none());
    }

    #[test]
    fn launch_args() {
        let mut req = LaunchRequest {
            session_id: SessionId::new(),
            program: "/bin/agy".into(),
            cwd: "/src".into(),
            model: Some("gemini-3-pro".into()),
            permission: PermissionPreset::AskFirst,
            first_message: Some("upgrade react".into()),
            agent_permission_mode: None,
            hooks: None,
        };
        assert_eq!(
            AntigravityAdapter.launch(&req).args,
            [
                "--model",
                "gemini-3-pro",
                "--prompt-interactive",
                "upgrade react"
            ]
        );
        req.permission = PermissionPreset::FullAuto;
        req.first_message = None;
        req.model = None;
        assert_eq!(
            AntigravityAdapter.launch(&req).args,
            ["--dangerously-skip-permissions"]
        );
        req.permission = PermissionPreset::AutoEdit;
        assert_eq!(
            AntigravityAdapter.resume("c-1", &req).unwrap().args,
            ["--conversation", "c-1", "--mode", "accept-edits"]
        );
    }
}
