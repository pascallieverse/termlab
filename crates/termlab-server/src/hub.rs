//! Live connections: paired machines and signed-in browsers, and who watches which
//! terminal. A terminal streams only while at least one browser watches it.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedSender;

pub type Tx = UnboundedSender<Outgoing>;

/// What a connection task sends to its socket.
#[derive(Debug, Clone)]
pub enum Outgoing {
    Text(String),
    /// Close the socket (the machine was removed, or the browser signed out).
    Close,
}

struct MachineConn {
    conn: u64,
    tx: Tx,
}

struct BrowserConn {
    tx: Tx,
    /// Web session this connection belongs to, so signing out closes it.
    web_session: i64,
    watching: HashSet<String>,
    /// The page shows the system monitor (it's open and can be seen).
    monitor: bool,
}

/// A machine's system monitor, while pages show it: the last two minutes.
#[derive(Default)]
struct SystemState {
    memory_total: u64,
    history: VecDeque<Value>,
    sessions: Value,
}

/// A little more than the two minutes the charts show.
const SYSTEM_HISTORY_MS: i64 = 135_000;

#[derive(Default)]
struct Inner {
    machines: HashMap<i64, MachineConn>,
    browsers: HashMap<u64, BrowserConn>,
    /// session id → (its machine, the browsers watching it)
    watchers: HashMap<String, (i64, HashSet<u64>)>,
    /// Bumped on each (dis)connect, so a delayed "offline" check can tell if it's stale.
    machine_generation: HashMap<i64, u64>,
    /// Machines whose going offline was already reported, until they're back for good: a
    /// computer that sleeps comes online for a minute at each maintenance wake.
    offline_reported: HashSet<i64>,
    /// Each machine's system monitor readings, while pages show them (memory only).
    system: HashMap<i64, SystemState>,
}

#[derive(Default)]
pub struct Hub {
    inner: Mutex<Inner>,
    next: AtomicU64,
    /// Screen sessions (`screen.rs`).
    pub screen: crate::screen::ScreenHub,
}

fn send(tx: &Tx, v: &Value) {
    let _ = tx.send(Outgoing::Text(v.to_string()));
}

impl Hub {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn next_id(&self) -> u64 {
        self.next.fetch_add(1, Ordering::Relaxed) + 1
    }

    // ---- machines ----------------------------------------------------------------------

    /// Registers a machine's connection (replacing an older one). Returns the generation.
    pub fn machine_connected(&self, machine: i64, conn: u64, tx: Tx) -> u64 {
        let mut g = self.lock();
        if let Some(old) = g.machines.insert(
            machine,
            MachineConn {
                conn,
                tx: tx.clone(),
            },
        ) {
            let _ = old.tx.send(Outgoing::Close);
        }
        let generation = g.machine_generation.entry(machine).or_default();
        *generation += 1;
        let generation = *generation;
        // Terminals someone is already watching start streaming again.
        let watched: Vec<String> = g
            .watchers
            .iter()
            .filter(|(_, (m, set))| *m == machine && !set.is_empty())
            .map(|(id, _)| id.clone())
            .collect();
        for id in watched {
            send(&tx, &json!({ "type": "watch", "id": id, "on": true }));
        }
        if g.browsers.values().any(|b| b.monitor) {
            send(&tx, &json!({ "type": "system.watch", "on": true }));
        }
        generation
    }

    /// Unregisters it if `conn` is still the current connection. Returns the new
    /// generation when it was, so the caller can mark the machine offline.
    pub fn machine_disconnected(&self, machine: i64, conn: u64) -> Option<u64> {
        let mut g = self.lock();
        if g.machines.get(&machine).is_some_and(|m| m.conn == conn) {
            g.machines.remove(&machine);
            g.system.remove(&machine);
            let generation = g.machine_generation.entry(machine).or_default();
            *generation += 1;
            let generation = *generation;
            let ids: Vec<(String, Vec<u64>)> = g
                .watchers
                .iter()
                .filter(|(_, (m, _))| *m == machine)
                .map(|(id, (_, set))| (id.clone(), set.iter().copied().collect()))
                .collect();
            for (id, browsers) in ids {
                for b in browsers {
                    if let Some(bc) = g.browsers.get(&b) {
                        send(&bc.tx, &json!({ "type": "watch", "id": id, "live": false }));
                    }
                }
            }
            Some(generation)
        } else {
            None
        }
    }

    pub fn machine_generation(&self, machine: i64) -> u64 {
        self.lock()
            .machine_generation
            .get(&machine)
            .copied()
            .unwrap_or(0)
    }

    /// True the first time a machine's outage is reported; false until [`Hub::machine_stable`].
    pub fn report_offline(&self, machine: i64) -> bool {
        self.lock().offline_reported.insert(machine)
    }

    /// The machine stayed connected long enough to count as back.
    pub fn machine_stable(&self, machine: i64) {
        self.lock().offline_reported.remove(&machine);
    }

    pub fn machine_online(&self, machine: i64) -> bool {
        self.lock().machines.contains_key(&machine)
    }

    /// Sends a message to a machine. False when it isn't connected.
    pub fn to_machine(&self, machine: i64, v: &Value) -> bool {
        match self.lock().machines.get(&machine) {
            Some(m) => m.tx.send(Outgoing::Text(v.to_string())).is_ok(),
            None => false,
        }
    }

    /// The machine was removed: tell it, then close its socket.
    pub fn revoke_machine(&self, machine: i64) {
        self.screen.close_machine(machine);
        let mut g = self.lock();
        if let Some(m) = g.machines.remove(&machine) {
            send(
                &m.tx,
                &json!({ "type": "bye", "reason": "This computer was removed from the server." }),
            );
            let _ = m.tx.send(Outgoing::Close);
        }
        g.watchers.retain(|_, (m, _)| *m != machine);
        g.system.remove(&machine);
    }

    // ---- system monitor ----------------------------------------------------------------

    /// A page shows the system monitor or stops showing it. Machines measure only while
    /// at least one does.
    pub fn set_monitor(&self, conn: u64, on: bool) {
        let mut g = self.lock();
        let before = g.browsers.values().any(|b| b.monitor);
        if let Some(b) = g.browsers.get_mut(&conn) {
            b.monitor = on;
        }
        Self::monitor_changed(&mut g, before);
    }

    fn monitor_changed(g: &mut Inner, before: bool) {
        let now = g.browsers.values().any(|b| b.monitor);
        if now == before {
            return;
        }
        if !now {
            g.system.clear();
        }
        for m in g.machines.values() {
            send(&m.tx, &json!({ "type": "system.watch", "on": now }));
        }
    }

    /// A reading from a machine: remembered, and returned as the message for pages. None
    /// when no page asked for it (a late one).
    pub fn system_reading(&self, machine: i64, msg: &Value) -> Option<Value> {
        let mut g = self.lock();
        if !g.browsers.values().any(|b| b.monitor) {
            return None;
        }
        let sample = clean_sample(&msg["sample"])?;
        let at = sample["at"].as_i64()?;
        let state = g.system.entry(machine).or_default();
        state.memory_total = msg["memoryTotal"].as_u64().unwrap_or(0);
        // Newer ones too, left from before the computer's clock was set back.
        state.history.retain(|s| {
            s["at"]
                .as_i64()
                .is_some_and(|t| (0..=SYSTEM_HISTORY_MS).contains(&(at - t)))
        });
        state.history.push_back(sample.clone());
        state.sessions = clean_sessions(&msg["sessions"]);
        Some(json!({
            "type": "system.updated", "machine_id": machine, "memoryTotal": state.memory_total,
            "sample": sample, "sessions": state.sessions,
        }))
    }

    /// Every machine's readings so far, for the overview.
    pub fn system_all(&self) -> Vec<Value> {
        self.lock()
            .system
            .iter()
            .map(|(id, s)| {
                json!({
                    "machine_id": id, "memoryTotal": s.memory_total,
                    "history": s.history, "sessions": s.sessions,
                })
            })
            .collect()
    }

    // ---- browsers ----------------------------------------------------------------------

    pub fn browser_connected(&self, conn: u64, web_session: i64, tx: Tx) {
        self.lock().browsers.insert(
            conn,
            BrowserConn {
                tx,
                web_session,
                watching: HashSet::new(),
                monitor: false,
            },
        );
    }

    pub fn browser_disconnected(&self, conn: u64) {
        let mut g = self.lock();
        let before = g.browsers.values().any(|b| b.monitor);
        let Some(b) = g.browsers.remove(&conn) else {
            return;
        };
        for id in b.watching {
            Self::unwatch_locked(&mut g, conn, &id);
        }
        Self::monitor_changed(&mut g, before);
    }

    /// Closes every browser connection of a web session (it signed out or was revoked).
    pub fn close_web_session(&self, web_session: i64) {
        self.screen.close_web_session(web_session);
        let g = self.lock();
        for b in g.browsers.values().filter(|b| b.web_session == web_session) {
            let _ = b.tx.send(Outgoing::Close);
        }
    }

    pub fn broadcast(&self, v: &Value) {
        let text = v.to_string();
        for b in self.lock().browsers.values() {
            let _ = b.tx.send(Outgoing::Text(text.clone()));
        }
    }

    /// A browser opens (`on`) or closes a terminal of `session` on `machine`.
    pub fn watch(&self, conn: u64, session: &str, machine: i64, on: bool) {
        let mut g = self.lock();
        if !g.browsers.contains_key(&conn) {
            return;
        }
        if on {
            let entry = g
                .watchers
                .entry(session.to_string())
                .or_insert((machine, HashSet::new()));
            entry.0 = machine;
            let first = entry.1.is_empty();
            entry.1.insert(conn);
            if let Some(b) = g.browsers.get_mut(&conn) {
                b.watching.insert(session.to_string());
            }
            let online = g.machines.contains_key(&machine);
            if let Some(b) = g.browsers.get(&conn) {
                send(
                    &b.tx,
                    &json!({ "type": "watch", "id": session, "live": online }),
                );
            }
            if online {
                if first {
                    if let Some(m) = g.machines.get(&machine) {
                        send(
                            &m.tx,
                            &json!({ "type": "watch", "id": session, "on": true }),
                        );
                    }
                } else if let Some(m) = g.machines.get(&machine) {
                    // A new viewer needs the screen too: ask for a fresh snapshot.
                    send(
                        &m.tx,
                        &json!({ "type": "watch", "id": session, "on": true }),
                    );
                }
            }
        } else {
            if let Some(b) = g.browsers.get_mut(&conn) {
                b.watching.remove(session);
            }
            Self::unwatch_locked(&mut g, conn, session);
        }
    }

    fn unwatch_locked(g: &mut Inner, conn: u64, session: &str) {
        let Some((machine, set)) = g.watchers.get_mut(session) else {
            return;
        };
        set.remove(&conn);
        if set.is_empty() {
            let machine = *machine;
            g.watchers.remove(session);
            if let Some(m) = g.machines.get(&machine) {
                send(
                    &m.tx,
                    &json!({ "type": "watch", "id": session, "on": false }),
                );
            }
        }
    }

    /// Terminal output from a machine, to everyone watching that session.
    pub fn output(&self, machine: i64, msg: &Value) {
        let Some(id) = msg.get("id").and_then(Value::as_str) else {
            return;
        };
        let g = self.lock();
        let Some((m, set)) = g.watchers.get(id) else {
            return;
        };
        if *m != machine {
            return;
        }
        let text = msg.to_string();
        for conn in set {
            if let Some(b) = g.browsers.get(conn) {
                let _ = b.tx.send(Outgoing::Text(text.clone()));
            }
        }
    }

    /// Keystrokes from a browser that watches the session.
    pub fn input(&self, conn: u64, session: &str, data: &str) -> bool {
        self.relay_from_watcher(
            conn,
            session,
            &json!({ "type": "input", "id": session, "data": data }),
        )
    }

    /// A chunk of a file a watching browser pasted into the session.
    pub fn upload(&self, conn: u64, session: &str, msg: &Value) -> bool {
        self.relay_from_watcher(conn, session, msg)
    }

    /// The terminal size a watching browser wants (None: it lets go, the app's size returns).
    pub fn resize(&self, conn: u64, session: &str, size: Option<(u16, u16)>) -> bool {
        let msg = match size {
            Some((cols, rows)) => {
                json!({ "type": "resize", "id": session, "cols": cols, "rows": rows })
            }
            None => json!({ "type": "resize", "id": session, "release": true }),
        };
        self.relay_from_watcher(conn, session, &msg)
    }

    /// Passes a message to the session's machine, only from a browser that watches it.
    fn relay_from_watcher(&self, conn: u64, session: &str, msg: &Value) -> bool {
        let g = self.lock();
        let Some((machine, set)) = g.watchers.get(session) else {
            return false;
        };
        if !set.contains(&conn) {
            return false;
        }
        match g.machines.get(machine) {
            Some(m) => {
                send(&m.tx, msg);
                true
            }
            None => false,
        }
    }
}

/// A machine's reading, checked: percentages within 0–100, nothing else passed on.
fn clean_sample(v: &Value) -> Option<Value> {
    let percent = |p: &Value| p.as_f64().map(|p| p.clamp(0.0, 100.0));
    Some(json!({
        "at": v["at"].as_i64()?,
        "cpuPercent": percent(&v["cpuPercent"])?,
        "memoryUsed": v["memoryUsed"].as_u64()?,
        "gpuPercent": percent(&v["gpuPercent"]),
    }))
}

/// What each session uses: ids are session uuids; at most 200.
fn clean_sessions(v: &Value) -> Value {
    let Some(list) = v.as_array() else {
        return Value::Null;
    };
    list.iter()
        .filter_map(|s| {
            let id = uuid::Uuid::parse_str(s["id"].as_str()?).ok()?;
            Some(json!({
                "id": id.to_string(),
                "cpuPercent": s["cpuPercent"].as_f64()?.clamp(0.0, 100.0),
                "memory": s["memory"].as_u64()?,
                "processes": s["processes"].as_u64()?,
            }))
        })
        .take(200)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::unbounded_channel;

    fn texts(rx: &mut tokio::sync::mpsc::UnboundedReceiver<Outgoing>) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(Outgoing::Text(t)) = rx.try_recv() {
            out.push(serde_json::from_str(&t).unwrap());
        }
        out
    }

    #[test]
    fn first_viewer_starts_streaming_and_last_stops_it() {
        let hub = Hub::default();
        let (mtx, mut mrx) = unbounded_channel();
        hub.machine_connected(7, 1, mtx);
        let (b1, mut b1rx) = unbounded_channel();
        let (b2, _b2rx) = unbounded_channel();
        hub.browser_connected(10, 1, b1);
        hub.browser_connected(11, 1, b2);

        hub.watch(10, "s1", 7, true);
        let m = texts(&mut mrx);
        assert_eq!(m[0]["type"], "watch");
        assert_eq!(m[0]["on"], true);
        assert_eq!(texts(&mut b1rx)[0]["live"], true);

        hub.watch(11, "s1", 7, true);
        hub.watch(10, "s1", 7, false);
        let _ = texts(&mut mrx);
        hub.watch(11, "s1", 7, false);
        let m = texts(&mut mrx);
        assert_eq!(m.last().unwrap()["on"], false);
    }

    #[test]
    fn output_goes_only_to_watchers_and_input_only_from_them() {
        let hub = Hub::default();
        let (mtx, mut mrx) = unbounded_channel();
        hub.machine_connected(7, 1, mtx);
        let (b1, mut b1rx) = unbounded_channel();
        let (b2, mut b2rx) = unbounded_channel();
        hub.browser_connected(10, 1, b1);
        hub.browser_connected(11, 1, b2);
        hub.watch(10, "s1", 7, true);
        let _ = (texts(&mut b1rx), texts(&mut mrx));

        hub.output(7, &json!({ "type": "output", "id": "s1", "data": "aGk=" }));
        assert_eq!(texts(&mut b1rx).len(), 1);
        assert!(texts(&mut b2rx).is_empty());
        // Another machine can't write into this session's viewers.
        hub.output(8, &json!({ "type": "output", "id": "s1", "data": "eA==" }));
        assert!(texts(&mut b1rx).is_empty());

        assert!(hub.input(10, "s1", "eA=="));
        assert!(!hub.input(11, "s1", "eA=="));
        assert_eq!(texts(&mut mrx).last().unwrap()["type"], "input");
    }

    #[test]
    fn a_stale_connection_doesnt_mark_the_machine_offline() {
        let hub = Hub::default();
        let (a, _ra) = unbounded_channel();
        let (b, _rb) = unbounded_channel();
        hub.machine_connected(7, 1, a);
        hub.machine_connected(7, 2, b);
        assert!(hub.machine_disconnected(7, 1).is_none());
        assert!(hub.machine_online(7));
        assert!(hub.machine_disconnected(7, 2).is_some());
        assert!(!hub.machine_online(7));
    }

    #[test]
    fn machines_measure_while_a_page_shows_the_system_monitor() {
        let hub = Hub::default();
        let (mtx, mut mrx) = unbounded_channel();
        hub.machine_connected(7, 1, mtx);
        let (b1, _r1) = unbounded_channel();
        let (b2, _r2) = unbounded_channel();
        hub.browser_connected(10, 1, b1);
        hub.browser_connected(11, 1, b2);
        let reading = json!({
            "memoryTotal": 1000,
            "sample": { "at": 5000, "cpuPercent": 250.0, "memoryUsed": 400, "gpuPercent": null, "extra": "dropped" },
            "sessions": [{ "id": "f47ac10b-58cc-4372-a567-0e02b2c3d479", "cpuPercent": 3.5, "memory": 10, "processes": 2 }, { "id": "not-a-uuid", "cpuPercent": 1, "memory": 1, "processes": 1 }],
        });
        // Nobody looks: nothing kept.
        assert!(hub.system_reading(7, &reading).is_none());

        hub.set_monitor(10, true);
        hub.set_monitor(11, true);
        let m = texts(&mut mrx);
        assert_eq!(m.len(), 1, "told once: {m:?}");
        assert_eq!(m[0], json!({ "type": "system.watch", "on": true }));

        let update = hub.system_reading(7, &reading).unwrap();
        assert_eq!(update["sample"]["cpuPercent"], 100.0);
        assert!(update["sample"]["extra"].is_null());
        assert_eq!(update["sessions"].as_array().unwrap().len(), 1);
        let mut later = reading.clone();
        later["sample"]["at"] = json!(5000 + 200_000);
        hub.system_reading(7, &later).unwrap();
        // The first one is more than two minutes older: dropped.
        assert_eq!(hub.system_all()[0]["history"].as_array().unwrap().len(), 1);

        // A machine that connects while pages look is told straight away.
        let (m2, mut m2rx) = unbounded_channel();
        hub.machine_connected(8, 2, m2);
        assert_eq!(texts(&mut m2rx)[0]["type"], "system.watch");

        hub.set_monitor(10, false);
        assert!(texts(&mut mrx).is_empty());
        hub.browser_disconnected(11);
        assert_eq!(
            texts(&mut mrx),
            [json!({ "type": "system.watch", "on": false })]
        );
        assert!(hub.system_all().is_empty());
    }

    #[test]
    fn an_outage_is_reported_once_until_the_machine_is_back_for_good() {
        let hub = Hub::default();
        assert!(hub.report_offline(7));
        // Brief reconnects (maintenance wakes) don't re-arm it.
        assert!(!hub.report_offline(7));
        hub.machine_stable(7);
        assert!(hub.report_offline(7));
    }
}
