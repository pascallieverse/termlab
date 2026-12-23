//! Tauri shell. Sessions live in `termlabd`; this side only relays requests, events and
//! terminal output, and owns window-level things (notifications, the dock badge).

mod background_image;
mod commands;
mod daemon;
mod global_instructions;
mod labels;
mod monitor;
mod music;
mod project_env;
mod project_notes;
mod remote_settings;
mod screen;
mod spotify;
mod station;
mod updates;
mod ytmusic;

use std::path::PathBuf;
use std::sync::Arc;

use tauri::Manager;
use termlab_core::DataDirs;

pub struct AppState {
    pub daemon: Arc<daemon::Daemon>,
    pub data_dir: PathBuf,
}

pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let builder = tauri::Builder::default();
    // Windows serves the stations' player page itself, on an https origin (see station.rs).
    #[cfg(windows)]
    let builder = builder.register_uri_scheme_protocol(station::SCHEME, station::protocol);
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            updates::setup(app)?;
            let dirs = DataDirs::for_user()?;
            std::fs::create_dir_all(&dirs.root)?;
            tracing::info!(data_dir = %dirs.root.display(), "starting Termlab");
            let daemon = daemon::Daemon::new(dirs.clone());
            tauri::async_runtime::spawn(daemon.clone().run(app.handle().clone()));
            app.manage(monitor::Monitor::start());
            app.manage(AppState {
                daemon,
                data_dir: dirs.root,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            background_image::background_image,
            background_image::set_background_image,
            background_image::remove_background_image,
            project_env::read_project_env,
            project_env::save_project_env,
            project_notes::read_project_notes,
            project_notes::save_project_notes,
            global_instructions::global_instructions,
            global_instructions::save_global_instructions,
            global_instructions::apply_global_instructions,
            labels::read_labels,
            labels::save_label,
            labels::delete_label,
            labels::set_session_labels,
            remote_settings::remote_settings,
            remote_settings::remote_settings_set,
            screen::screen_status,
            screen::screen_set,
            screen::screen_request_permission,
            screen::screen_stop,
            commands::daemon_call,
            commands::attach_session,
            commands::detach_session,
            commands::daemon_status,
            commands::restart_daemon,
            commands::open_in_terminal,
            commands::youtube_live_video,
            commands::danbooru_posts,
            commands::danbooru_autocomplete,
            commands::open_external,
            commands::open_transcript_link,
            commands::system_volume,
            commands::set_system_volume,
            monitor::system_stats,
            monitor::system_monitor,
            updates::update_check,
            updates::update_install,
            music::music_dock,
            music::music_hide,
            music::music_close,
            music::music_navigate,
            music::music_volume,
            music::music_state,
            music::music_signing_in,
            music::music_control,
            station::station_open,
            station::station_place,
            station::station_post,
            station::station_events,
            station::station_stop,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Termlab");
}
