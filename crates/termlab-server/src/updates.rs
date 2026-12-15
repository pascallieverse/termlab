//! Whether a newer Termlab is out. The server looks at the latest GitHub release when it
//! starts and every six hours, for Settings › About and the header's notice. It never
//! downloads or installs anything: upgrading stays a step the owner takes (see
//! docs/self-hosting.md). `--update-check false` switches the look-up off.

use std::sync::Mutex;
use std::time::Duration;

use serde_json::{Value, json};

use crate::AppRef;
use crate::util::now;

const REPO: &str = "pascallieverse/termlab";
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const FIRST: Duration = Duration::from_secs(20);
const EVERY: Duration = Duration::from_secs(6 * 3600);
/// After a failed look-up (offline, rate-limited).
const RETRY: Duration = Duration::from_secs(30 * 60);

#[derive(Default)]
pub struct Updates(Mutex<Option<Latest>>);

#[derive(Clone, Debug, PartialEq)]
struct Latest {
    version: String,
    url: String,
    published_at: Option<String>,
    checked_at: String,
}

impl Updates {
    fn get(&self) -> Option<Latest> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn set(&self, latest: Latest) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(latest);
    }
}

/// What the web UI shows: this server's version, the latest release, and how to upgrade.
pub fn view(app: &AppRef) -> Value {
    let latest = app.updates.get();
    let available = latest.as_ref().is_some_and(|l| newer(&l.version, CURRENT));
    json!({
        "current": CURRENT,
        "enabled": app.cfg.update_check,
        "latest": latest.map(|l| json!({
            "version": l.version, "url": l.url, "published_at": l.published_at, "checked_at": l.checked_at,
        })),
        "available": available,
        // How it was installed, for the upgrade instructions.
        "install": if in_container() { "docker" } else { "binary" },
        "arch": std::env::consts::ARCH,
    })
}

fn in_container() -> bool {
    std::path::Path::new("/.dockerenv").exists()
        || std::path::Path::new("/run/.containerenv").exists()
}

/// Looks now and then, and tells signed-in pages when the answer changes.
pub fn spawn(app: AppRef) {
    if !app.cfg.update_check {
        return;
    }
    tokio::spawn(async move {
        tokio::time::sleep(FIRST).await;
        loop {
            let wait = match look(&app).await {
                Ok(latest) => {
                    let changed = app
                        .updates
                        .get()
                        .is_none_or(|l| l.version != latest.version);
                    if newer(&latest.version, CURRENT) && changed {
                        tracing::info!(latest = %latest.version, current = CURRENT, "a newer Termlab Server is out");
                    }
                    app.updates.set(latest);
                    if changed {
                        app.hub.broadcast(
                            &json!({ "type": "updates.updated", "updates": view(&app) }),
                        );
                    }
                    EVERY
                }
                Err(e) => {
                    tracing::debug!(error = %e, "couldn't look for updates");
                    RETRY
                }
            };
            tokio::time::sleep(wait).await;
        }
    });
}

async fn look(app: &AppRef) -> Result<Latest, String> {
    let res = app
        .http
        .get(format!(
            "https://api.github.com/repos/{REPO}/releases/latest"
        ))
        .header("user-agent", format!("termlab-server/{CURRENT}"))
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("GitHub answered {}", res.status()));
    }
    let body: Value = res.json().await.map_err(|e| e.to_string())?;
    parse(&body).ok_or_else(|| "unexpected answer from GitHub".into())
}

/// The release's version and page, checked: only digits and dots, and a page of this repo.
fn parse(body: &Value) -> Option<Latest> {
    let version = body["tag_name"]
        .as_str()?
        .trim_start_matches('v')
        .to_string();
    if version.is_empty()
        || version.len() > 20
        || !version.chars().all(|c| c.is_ascii_digit() || c == '.')
    {
        return None;
    }
    let page = format!("https://github.com/{REPO}/releases/");
    let url = body["html_url"]
        .as_str()
        .filter(|u| u.starts_with(&page) && u.len() < 200)
        .map_or_else(|| format!("{page}tag/v{version}"), str::to_string);
    Some(Latest {
        version,
        url,
        published_at: body["published_at"]
            .as_str()
            .map(|s| s.chars().take(40).collect()),
        checked_at: now(),
    })
}

/// Whether version `a` (e.g. "0.2.31") is newer than `b`.
fn newer(a: &str, b: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> {
        v.split(['.', '-', '+'])
            .map(|x| x.parse().unwrap_or(0))
            .collect()
    };
    let (a, b) = (parts(a), parts(b));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (
            a.get(i).copied().unwrap_or(0),
            b.get(i).copied().unwrap_or(0),
        );
        if x != y {
            return x > y;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions() {
        assert!(newer("0.2.31", "0.2.30"));
        assert!(newer("0.3.0", "0.2.99"));
        assert!(newer("0.2.10", "0.2.9"));
        assert!(!newer("0.2.30", "0.2.30"));
        assert!(!newer("0.2.29", "0.2.30"));
    }

    #[test]
    fn reads_only_a_plain_release() {
        let ok = json!({ "tag_name": "v0.2.31", "html_url": "https://github.com/pascallieverse/termlab/releases/tag/v0.2.31", "published_at": "2026-12-15T12:00:00Z" });
        let l = parse(&ok).unwrap();
        assert_eq!(l.version, "0.2.31");
        assert_eq!(
            l.url,
            "https://github.com/pascallieverse/termlab/releases/tag/v0.2.31"
        );

        // A page elsewhere is replaced by this repo's; an odd tag is refused.
        let elsewhere = json!({ "tag_name": "v0.2.31", "html_url": "https://evil.example/x" });
        assert_eq!(
            parse(&elsewhere).unwrap().url,
            "https://github.com/pascallieverse/termlab/releases/tag/v0.2.31"
        );
        assert!(parse(&json!({ "tag_name": "v0.2.31<script>" })).is_none());
        assert!(parse(&json!({})).is_none());
    }
}
