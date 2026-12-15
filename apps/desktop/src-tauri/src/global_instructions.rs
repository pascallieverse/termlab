//! Global instructions: one text every agent follows, kept in each agent's own user-level
//! instructions file (see `termlab_core::instructions`).
//!
//! Kept by the app, like project notes: the files are the user's own and need no session,
//! so this works with any version of the background service. The caller says which agents
//! are installed (the service knows); only their files are ever written.

use std::collections::BTreeSet;
use std::sync::OnceLock;

use tauri::State;
use termlab_core::env::UserEnv;
use termlab_core::instructions::{self, Overview};
use termlab_core::model::AgentId;

use crate::AppState;

/// The login shell's environment, for variables that move an agent's folder (`CODEX_HOME`,
/// `XDG_CONFIG_HOME`, …): an app started from the Dock doesn't have them. Captured once.
fn user_env() -> &'static UserEnv {
    static ENV: OnceLock<UserEnv> = OnceLock::new();
    ENV.get_or_init(UserEnv::capture_login_shell)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// The saved text and where each agent's file stands.
#[tauri::command]
pub async fn global_instructions(
    state: State<'_, AppState>,
    installed: Vec<AgentId>,
) -> Result<Overview, String> {
    let dir = state.data_dir.clone();
    blocking(move || instructions::overview(&dir, user_env(), &installed)).await
}

/// Saves the text and the files turned off, and writes the files to match.
#[tauri::command]
pub async fn save_global_instructions(
    state: State<'_, AppState>,
    text: String,
    off: BTreeSet<String>,
    installed: Vec<AgentId>,
) -> Result<Overview, String> {
    let dir = state.data_dir.clone();
    blocking(move || instructions::save(&dir, user_env(), text, off, &installed, now_ms())).await
}

/// Writes the files to match what's saved (after an agent is installed, say).
#[tauri::command]
pub async fn apply_global_instructions(
    state: State<'_, AppState>,
    installed: Vec<AgentId>,
) -> Result<Overview, String> {
    let dir = state.data_dir.clone();
    blocking(move || instructions::apply(&dir, user_env(), &installed)).await
}
