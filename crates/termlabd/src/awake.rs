//! Keeps the computer from falling asleep when idle while it's linked for remote access
//! (Settings › Remote access › "Keep this computer awake"). A sleeping computer drops off
//! the server and only reconnects for the minute or so of each maintenance wake.
//!
//! The display may still turn off and the screen may still lock. On macOS and Windows only
//! idle sleep is held off (choosing Sleep or closing a laptop's lid still works); a Mac on
//! battery sleeps as usual. On Linux the desktop's automatic suspend goes through logind's
//! sleep call, so the inhibitor blocks sleep as a whole (the desktop says Termlab holds it).

/// Holds the request until dropped.
pub struct Awake {
    _hold: imp::Hold,
}

impl Awake {
    pub fn hold() -> Option<Self> {
        imp::hold().map(|_hold| Self { _hold })
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use std::process::{Child, Command, Stdio};

    /// `caffeinate -s` (no system sleep while on AC power; a laptop on battery still
    /// sleeps); `-w` ends it with this process should the daemon crash.
    pub struct Hold(Child);

    impl Drop for Hold {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    pub fn hold() -> Option<Hold> {
        Command::new("/usr/bin/caffeinate")
            .args(["-s", "-w", &std::process::id().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()
            .map(Hold)
    }
}

#[cfg(windows)]
mod imp {
    /// `SetThreadExecutionState` on a thread of its own, which waits until this is dropped.
    pub struct Hold(Option<std::sync::mpsc::Sender<()>>);

    impl Drop for Hold {
        fn drop(&mut self) {
            self.0.take();
        }
    }

    #[allow(unsafe_code)]
    pub fn hold() -> Option<Hold> {
        use windows::Win32::System::Power::{
            ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SetThreadExecutionState,
        };
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        std::thread::Builder::new()
            .name("keep-awake".into())
            .spawn(move || {
                // SAFETY: plain Win32 call with valid flags; it applies to this thread.
                unsafe {
                    SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                }
                // Until the sender is dropped.
                let _ = rx.recv();
                // SAFETY: as above.
                unsafe {
                    SetThreadExecutionState(ES_CONTINUOUS);
                }
            })
            .ok()?;
        Some(Hold(Some(tx)))
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use std::process::{Child, Command, Stdio};

    /// A logind inhibitor (idle and sleep), held by `systemd-inhibit` for as long as it runs.
    pub struct Hold(Child);

    impl Drop for Hold {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    pub fn hold() -> Option<Hold> {
        Command::new("systemd-inhibit")
            .args([
                "--what=sleep:idle",
                "--who=Termlab",
                "--why=Linked for remote access",
                "--mode=block",
                "sleep",
                "infinity",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()
            .map(Hold)
    }
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod imp {
    pub struct Hold;

    pub fn hold() -> Option<Hold> {
        None
    }
}
