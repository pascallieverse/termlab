//! The system monitor in the header: how busy the computer's CPU, memory and GPU are, and
//! what each session accounts for (measured by `termlab_core::system`).
//!
//! The app reads this itself rather than asking the daemon, so it works with a daemon from an
//! older build.

use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use tauri::State;
use termlab_core::system::{Readings, SystemStats};

/// The page asks for readings while it can be seen. Once it hasn't for this long (the system
/// suspends it when its window is covered) they are taken here, so the charts have no gaps.
const UNASKED: Duration = Duration::from_secs(4);

pub struct Monitor(Arc<Shared>);

#[derive(Default)]
struct Shared {
    readings: Mutex<Readings>,
    /// The setting: off, nothing is measured.
    on: Mutex<bool>,
    switched: Condvar,
}

impl Monitor {
    pub fn start() -> Self {
        let shared = Arc::new(Shared::default());
        let background = shared.clone();
        let spawned = std::thread::Builder::new()
            .name("system-monitor".into())
            .spawn(move || background.run());
        if let Err(e) = spawned {
            tracing::warn!(error = %e, "the system monitor won't measure in the background");
        }
        Self(shared)
    }
}

impl Shared {
    fn readings(&self) -> MutexGuard<'_, Readings> {
        self.readings.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn on(&self) -> MutexGuard<'_, bool> {
        self.on.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn run(&self) {
        loop {
            if !*self.on() {
                self.readings().clear_history();
                drop(
                    self.switched
                        .wait_while(self.on(), |on| !*on)
                        .unwrap_or_else(|e| e.into_inner()),
                );
            }
            let wait = {
                let mut readings = self.readings();
                let age = readings.sampled_at().map(|at| at.elapsed());
                match age {
                    Some(age) if age < UNASKED => UNASKED - age,
                    _ => {
                        tracing::trace!("not asked lately");
                        readings.sample();
                        UNASKED
                    }
                }
            };
            drop(
                self.switched
                    .wait_timeout_while(self.on(), wait, |on| *on)
                    .unwrap_or_else(|e| e.into_inner()),
            );
        }
    }
}

/// Turns measuring on or off (Settings > Appearance > System monitor).
#[tauri::command]
pub fn system_monitor(monitor: State<'_, Monitor>, on: bool) {
    *monitor.0.on() = on;
    monitor.0.switched.notify_all();
}

/// What the computer is using now, and was just before; with `sessions`, also what each
/// session's processes use.
#[tauri::command]
pub async fn system_stats(
    monitor: State<'_, Monitor>,
    sessions: bool,
) -> Result<SystemStats, String> {
    let shared = monitor.0.clone();
    // Reading blocks, for a moment when there's no recent reading to compare with.
    tauri::async_runtime::spawn_blocking(move || shared.readings().read(sessions))
        .await
        .map_err(|e| format!("couldn't read the system's usage: {e}"))
}
