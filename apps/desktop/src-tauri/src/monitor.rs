//! The system monitor in the header: how busy the computer's CPU, memory and GPU are, and
//! what each session accounts for.
//!
//! The app reads this itself rather than asking the daemon, so it works with a daemon from an
//! older build. A session's processes are known by `TERMLAB_SESSION_ID`, which the daemon
//! sets on every agent it starts: whatever the agent starts inherits it, even a dev server
//! that has since been detached from it.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::State;
use termlab_core::model::now_ms;

const SESSION_VAR: &str = "TERMLAB_SESSION_ID=";
/// CPU use is measured between two readings. With the previous one older than this (the
/// window was hidden, say) a new pair is taken, so the figure is about now.
const STALE: Duration = Duration::from_secs(10);

/// The page asks for readings while it can be seen. Once it hasn't for this long (the system
/// suspends it when its window is covered) they are taken here, so the charts have no gaps.
const UNASKED: Duration = Duration::from_secs(4);
/// A little more than the two minutes the charts show.
const HISTORY_MS: i64 = 135_000;

pub struct Monitor(Arc<Shared>);

#[derive(Default)]
struct Shared {
    readings: Mutex<Readings>,
    /// The setting: off, nothing is measured.
    on: Mutex<bool>,
    switched: Condvar,
}

#[derive(Default)]
struct Readings {
    system: System,
    cpu_at: Option<Instant>,
    processes_at: Option<Instant>,
    gpu: gpu::Gpu,
    sampled_at: Option<Instant>,
    history: VecDeque<Sample>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemStats {
    memory_total: u64,
    /// The last two minutes, oldest first; the last one is now.
    history: Vec<Sample>,
    /// Only when asked for.
    sessions: Option<Vec<SessionStats>>,
}

/// The whole computer at one moment.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Sample {
    at: i64,
    /// 100 is every core busy.
    cpu_percent: f32,
    memory_used: u64,
    /// None where the GPU doesn't report it.
    gpu_percent: Option<f32>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStats {
    id: String,
    /// On the same scale as the computer's.
    cpu_percent: f32,
    memory: u64,
    processes: usize,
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
                self.readings().history.clear();
                drop(
                    self.switched
                        .wait_while(self.on(), |on| !*on)
                        .unwrap_or_else(|e| e.into_inner()),
                );
            }
            let wait = {
                let mut readings = self.readings();
                let age = readings.sampled_at.map(|at| at.elapsed());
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

fn stale(at: Option<Instant>) -> bool {
    at.is_none_or(|at| at.elapsed() > STALE)
}

impl Readings {
    fn read(&mut self, sessions: bool) -> SystemStats {
        if sessions {
            if stale(self.processes_at) {
                self.refresh_processes();
                std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
            }
            self.refresh_processes();
            self.processes_at = Some(Instant::now());
        }
        self.sample();
        SystemStats {
            memory_total: self.system.total_memory(),
            history: self.history.iter().cloned().collect(),
            sessions: sessions.then(|| self.sessions()),
        }
    }

    /// Measures the computer and adds it to the history.
    fn sample(&mut self) {
        if stale(self.cpu_at) {
            self.system.refresh_cpu_usage();
            std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
            self.cpu_at = None;
        }
        // Two readings almost at once have too little between them to measure.
        if self
            .cpu_at
            .is_none_or(|at| at.elapsed() >= sysinfo::MINIMUM_CPU_UPDATE_INTERVAL)
        {
            self.system.refresh_cpu_usage();
            self.cpu_at = Some(Instant::now());
        }
        self.system.refresh_memory();
        let sample = Sample {
            at: now_ms(),
            cpu_percent: self.system.global_cpu_usage(),
            memory_used: self.system.used_memory(),
            gpu_percent: self.gpu.percent().map(|p| p.clamp(0.0, 100.0)),
        };
        // Newer ones too, left from before the clock was set back.
        self.history
            .retain(|s| (0..=HISTORY_MS).contains(&(sample.at - s.at)));
        self.history.push_back(sample);
        self.sampled_at = Some(Instant::now());
        tracing::trace!("measured");
    }

    fn refresh_processes(&mut self) {
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing()
                .with_cpu()
                .with_memory()
                .with_environ(UpdateKind::OnlyIfNotSet)
                .without_tasks(),
        );
    }

    fn sessions(&self) -> Vec<SessionStats> {
        let cores = self.system.cpus().len().max(1) as f32;
        let processes = self
            .system
            .processes()
            .iter()
            .map(|(pid, p)| {
                let session = p
                    .environ()
                    .iter()
                    .find_map(|v| v.to_str()?.strip_prefix(SESSION_VAR))
                    .map(str::to_owned);
                let process = Process {
                    parent: p.parent(),
                    session,
                    cpu_percent: p.cpu_usage() / cores,
                    memory: p.memory(),
                };
                (*pid, process)
            })
            .collect();
        by_session(&processes)
    }
}

struct Process {
    parent: Option<Pid>,
    session: Option<String>,
    cpu_percent: f32,
    memory: u64,
}

/// Adds the processes up per session. One whose environment can't be read (macOS hides that
/// of its own programs, such as `/bin/zsh`) counts towards its parent's session.
fn by_session(processes: &HashMap<Pid, Process>) -> Vec<SessionStats> {
    let mut sessions: HashMap<&str, SessionStats> = HashMap::new();
    for process in processes.values() {
        let mut at = Some(process);
        // Bounded: reused process ids could make a loop.
        let session = (0..64).find_map(|_| {
            let p = at?;
            at = p.parent.and_then(|pid| processes.get(&pid));
            p.session.as_deref()
        });
        let Some(id) = session else { continue };
        let total = sessions.entry(id).or_insert_with(|| SessionStats {
            id: id.to_owned(),
            ..Default::default()
        });
        total.cpu_percent += process.cpu_percent;
        total.memory += process.memory;
        total.processes += 1;
    }
    sessions.into_values().collect()
}

/// macOS: the graphics driver's own counter, in the I/O registry.
#[cfg(target_os = "macos")]
mod gpu {
    #[derive(Default)]
    pub struct Gpu;

    impl Gpu {
        pub fn percent(&mut self) -> Option<f32> {
            let out = std::process::Command::new("/usr/sbin/ioreg")
                .args(["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"])
                .output()
                .ok()?;
            utilization(&String::from_utf8_lossy(&out.stdout))
        }
    }

    /// The busiest GPU's `"Device Utilization %"=28`.
    fn utilization(text: &str) -> Option<f32> {
        text.split("\"Device Utilization %\"=")
            .skip(1)
            .filter_map(|rest| {
                let end = rest.find(|c: char| !c.is_ascii_digit())?;
                rest[..end].parse().ok()
            })
            .reduce(f32::max)
    }

    #[test]
    fn reads_the_busiest_gpu() {
        let one = r#""PerformanceStatistics" = {"Tiler Utilization %"=90,"Device Utilization %"=28,"SplitSceneCount"=0}"#;
        let two = r#""PerformanceStatistics" = {"Device Utilization %"=41}"#;
        assert_eq!(utilization(one), Some(28.0));
        assert_eq!(utilization(&format!("{one}\n{two}")), Some(41.0));
        assert_eq!(utilization("\"IOClass\" = \"IOAccelerator\""), None);
    }
}

/// Linux: the kernel's counter where the driver has one (AMD), NVIDIA's own tool for its
/// cards. Intel's driver offers neither.
#[cfg(target_os = "linux")]
mod gpu {
    #[derive(Default)]
    pub struct Gpu;

    impl Gpu {
        pub fn percent(&mut self) -> Option<f32> {
            [from_kernel(), from_nvidia()]
                .into_iter()
                .flatten()
                .reduce(f32::max)
        }
    }

    fn from_kernel() -> Option<f32> {
        std::fs::read_dir("/sys/class/drm")
            .ok()?
            .flatten()
            .filter_map(|card| {
                let busy = card.path().join("device/gpu_busy_percent");
                std::fs::read_to_string(busy).ok()?.trim().parse().ok()
            })
            .reduce(f32::max)
    }

    fn from_nvidia() -> Option<f32> {
        // Only there while NVIDIA's driver is loaded.
        if !std::path::Path::new("/proc/driver/nvidia/version").exists() {
            return None;
        }
        let out = std::process::Command::new("nvidia-smi")
            .args([
                "--query-gpu=utilization.gpu",
                "--format=csv,noheader,nounits",
            ])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .reduce(f32::max)
    }
}

/// Windows: the "GPU Engine" performance counters, which Task Manager shows too.
#[cfg(windows)]
mod gpu {
    #![allow(unsafe_code)]

    use windows::Win32::System::Performance::{
        PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhOpenQueryW,
    };
    use windows::core::w;

    #[derive(Default)]
    pub struct Gpu(State);

    #[derive(Default)]
    enum State {
        #[default]
        New,
        Open(Query),
        Unavailable,
    }

    struct Query {
        query: PDH_HQUERY,
        counter: PDH_HCOUNTER,
    }

    // SAFETY: PDH handles belong to the process, not to a thread, and are only used through
    // `&mut Gpu`.
    unsafe impl Send for Query {}

    impl Drop for Query {
        fn drop(&mut self) {
            // SAFETY: the handle was opened by `Query::open` and is closed only here.
            unsafe { PdhCloseQuery(self.query) };
        }
    }

    impl Gpu {
        /// None the first time: the counters are measured between two readings.
        pub fn percent(&mut self) -> Option<f32> {
            if let State::New = self.0 {
                self.0 = Query::open().map_or(State::Unavailable, State::Open);
            }
            match &self.0 {
                State::Open(query) => query.read(),
                _ => None,
            }
        }
    }

    impl Query {
        fn open() -> Option<Self> {
            let mut query = PDH_HQUERY::default();
            // SAFETY: `query` outlives the call that fills it in.
            if unsafe { PdhOpenQueryW(None, 0, &mut query) } != 0 {
                return None;
            }
            let mut opened = Self {
                query,
                counter: PDH_HCOUNTER::default(),
            };
            let path = w!("\\GPU Engine(*)\\Utilization Percentage");
            // SAFETY: the query is open, the path is a literal, `counter` outlives the call.
            let added = unsafe { PdhAddEnglishCounterW(query, path, 0, &mut opened.counter) };
            (added == 0).then_some(opened)
        }

        fn read(&self) -> Option<f32> {
            let (mut size, mut count) = (0u32, 0u32);
            // SAFETY: the query and its counter are open. The first call only asks for the
            // size; the second gets a buffer of at least that size, aligned for the items.
            // The names point into that buffer, which lives until the end of the block.
            unsafe {
                if PdhCollectQueryData(self.query) != 0 {
                    return None;
                }
                let asked = PdhGetFormattedCounterArrayW(
                    self.counter,
                    PDH_FMT_DOUBLE,
                    &mut size,
                    &mut count,
                    None,
                );
                if asked != PDH_MORE_DATA {
                    return None;
                }
                let item = size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>();
                let mut items =
                    vec![PDH_FMT_COUNTERVALUE_ITEM_W::default(); (size as usize).div_ceil(item)];
                let got = PdhGetFormattedCounterArrayW(
                    self.counter,
                    PDH_FMT_DOUBLE,
                    &mut size,
                    &mut count,
                    Some(items.as_mut_ptr()),
                );
                if got != 0 {
                    return None;
                }
                super::busiest_engine(items.iter().take(count as usize).filter_map(|i| {
                    // 0 and 1 are PDH's "valid" statuses; a process that just ended has another.
                    (i.FmtValue.CStatus <= 1)
                        .then(|| {
                            Some((i.szName.to_string().ok()?, i.FmtValue.Anonymous.doubleValue))
                        })
                        .flatten()
                }))
            }
        }
    }
}

/// Windows counts per process and engine (`pid_812_luid_0x0_0xB3F1_phys_0_eng_0_engtype_3D`).
/// An engine's load is the sum over its processes, and the GPU is as busy as its busiest
/// engine, as in Task Manager.
#[cfg(any(windows, test))]
fn busiest_engine(counters: impl Iterator<Item = (String, f64)>) -> Option<f32> {
    let mut engines: HashMap<String, f64> = HashMap::new();
    for (name, percent) in counters {
        let engine = name.find("luid_").map_or(&*name, |at| &name[at..]);
        *engines.entry(engine.to_owned()).or_default() += percent;
    }
    engines.into_values().reduce(f64::max).map(|p| p as f32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(parent: u32, session: Option<&str>, cpu_percent: f32, memory: u64) -> Process {
        Process {
            parent: Some(Pid::from_u32(parent)),
            session: session.map(str::to_owned),
            cpu_percent,
            memory,
        }
    }

    #[test]
    fn adds_processes_up_per_session() {
        let processes = HashMap::from([
            // The daemon, with two agents.
            (Pid::from_u32(10), process(1, None, 50.0, 1000)),
            (Pid::from_u32(20), process(10, Some("a"), 1.0, 100)),
            (Pid::from_u32(30), process(10, Some("b"), 2.0, 200)),
            // a's shell, whose environment can't be read, and what that runs.
            (Pid::from_u32(21), process(20, None, 4.0, 10)),
            (Pid::from_u32(22), process(21, None, 8.0, 20)),
            // Started by b, detached from it since.
            (Pid::from_u32(31), process(1, Some("b"), 16.0, 30)),
            // Its parent is gone; and two that name each other.
            (Pid::from_u32(40), process(99, None, 32.0, 40)),
            (Pid::from_u32(50), process(51, None, 32.0, 40)),
            (Pid::from_u32(51), process(50, None, 32.0, 40)),
        ]);
        let mut sessions = by_session(&processes);
        sessions.sort_by(|a, b| a.id.cmp(&b.id));
        let stats = |id: &str, cpu_percent, memory, processes| SessionStats {
            id: id.into(),
            cpu_percent,
            memory,
            processes,
        };
        assert_eq!(
            sessions,
            [stats("a", 13.0, 130, 3), stats("b", 18.0, 230, 2)]
        );
    }

    #[test]
    fn the_gpu_is_as_busy_as_its_busiest_engine() {
        let counters = [
            ("pid_1_luid_0x0_0xB3F1_phys_0_eng_0_engtype_3D", 20.0),
            ("pid_2_luid_0x0_0xB3F1_phys_0_eng_0_engtype_3D", 15.0),
            (
                "pid_1_luid_0x0_0xB3F1_phys_0_eng_4_engtype_VideoDecode",
                30.0,
            ),
        ];
        let busiest = busiest_engine(counters.into_iter().map(|(n, p)| (n.to_owned(), p)));
        assert_eq!(busiest, Some(35.0));
        assert_eq!(busiest_engine(std::iter::empty()), None);
    }

    /// Reads this computer, as the header does.
    #[test]
    fn reads_this_computer() {
        let mut readings = Readings::default();
        readings.sample();
        let stats = readings.read(true);
        assert_eq!(stats.history.len(), 2);
        for s in &stats.history {
            assert!((0.0..=100.0).contains(&s.cpu_percent));
            assert!(s.memory_used > 0 && s.memory_used <= stats.memory_total);
            assert!(s.gpu_percent.is_none_or(|p| (0.0..=100.0).contains(&p)));
        }
        assert!(stats.sessions.is_some());
        println!("{}", serde_json::to_string_pretty(&stats).expect("json"));
    }
}
