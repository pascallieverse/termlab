//! Settings › Remote access › "Keep this computer awake". A file in Termlab's data folder
//! (`termlab_core::remote::RemoteSettings`), written only here; `termlabd` holds the
//! computer awake while it's linked and the switch is on.

use tauri::State;
use termlab_core::remote::{self, RemoteSettings};

use crate::AppState;

#[tauri::command]
pub fn remote_settings(state: State<'_, AppState>) -> RemoteSettings {
    remote::load_settings(&state.data_dir)
}

#[tauri::command]
pub fn remote_settings_set(
    state: State<'_, AppState>,
    keep_awake: bool,
) -> Result<RemoteSettings, String> {
    let s = RemoteSettings { keep_awake };
    remote::save_settings(&state.data_dir, s).map_err(|e| e.to_string())?;
    Ok(s)
}
