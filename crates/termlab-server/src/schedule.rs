//! Schedules: triggers that start a session on a cron schedule instead of when their URL
//! is called. They are rows of `webhook_triggers` with `kind = 'schedule'`, so they share
//! the computer, project, agent, labels and call log of incoming webhooks
//! (see incoming.rs); this file has the clock.
//!
//! A run that finds its computer offline waits for it for up to half an hour, then counts
//! as missed. Runs missed while the server was down are not made up: the schedule goes on
//! from the next time after now.

use std::time::Duration;

use jiff::{Timestamp, tz::TimeZone};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppRef;
use crate::util::{ApiError, ApiResult};

/// How long a run waits for its computer before it counts as missed.
pub const GRACE: Duration = Duration::from_secs(30 * 60);
/// Runs can't come closer together than this: each one starts a session.
const MIN_GAP: Duration = Duration::from_secs(5 * 60);
/// How often the clock looks for runs that are due.
const TICK: Duration = Duration::from_secs(10);
const EXPR_MAX: usize = 120;

/// A checked schedule: five cron fields and an IANA time zone.
pub struct Schedule(cronexpr::Crontab);

impl Schedule {
    /// `expr` is standard cron (minute hour day month weekday, with `*/n`, ranges, lists
    /// and names), `tz` a name like `Europe/Amsterdam`.
    pub fn parse(expr: &str, tz: &str) -> Result<Self, String> {
        let expr = expr.split_whitespace().collect::<Vec<_>>().join(" ");
        if expr.is_empty() {
            return Err("Say when it runs.".into());
        }
        if expr.len() > EXPR_MAX {
            return Err("That schedule is too long.".into());
        }
        if expr.split(' ').count() != 5 {
            return Err(
                "A schedule has five parts: minute, hour, day of the month, month and day of the week (like 0 9 * * 1-5)."
                    .into(),
            );
        }
        let tz = tz.trim();
        if tz.is_empty() || tz.contains(char::is_whitespace) || TimeZone::get(tz).is_err() {
            return Err(format!(
                "Unknown time zone “{}”.",
                crate::util::clip(tz, 60)
            ));
        }
        let crontab = cronexpr::parse_crontab(&format!("{expr} {tz}"))
            .map_err(|_| format!("“{expr}” isn't a schedule Termlab understands."))?;
        let s = Self(crontab);
        // Every interval between the next runs, so `*/1 9 * * *` is caught as well as `* * * * *`.
        let runs = s.upcoming(Timestamp::now(), 60);
        if runs.is_empty() {
            return Err("That schedule never runs.".into());
        }
        let too_close = runs
            .windows(2)
            .any(|w| w[1].duration_since(w[0]).unsigned_abs().lt(&MIN_GAP));
        if too_close {
            return Err("Runs must be at least 5 minutes apart: each one starts a session.".into());
        }
        Ok(s)
    }

    /// The first run after `t`.
    pub fn next_after(&self, t: Timestamp) -> Option<Timestamp> {
        self.0.find_next(t).ok().map(|z| z.timestamp())
    }

    /// The next `n` runs after `t`.
    pub fn upcoming(&self, t: Timestamp, n: usize) -> Vec<Timestamp> {
        let Ok(iter) = self.0.iter_after(t) else {
            return Vec::new();
        };
        iter.take(n)
            .map_while(Result::ok)
            .map(|z| z.timestamp())
            .collect()
    }
}

/// A time in the schedule's own zone, with its offset (RFC 3339).
fn zoned(t: Timestamp, tz: &str) -> String {
    match TimeZone::get(tz) {
        Ok(zone) => t
            .to_zoned(zone)
            .strftime("%Y-%m-%dT%H:%M:%S%:z")
            .to_string(),
        Err(_) => stamp(t),
    }
}

/// A time in the schedule's own zone, for a sentence: "Mon 15 Dec 09:00".
pub fn local_time(t: Timestamp, tz: &str) -> String {
    match TimeZone::get(tz) {
        Ok(zone) => t.to_zoned(zone).strftime("%a %-d %b %H:%M").to_string(),
        Err(_) => t.strftime("%a %-d %b %H:%M UTC").to_string(),
    }
}

/// RFC 3339 in UTC, as the rest of the database stores times.
pub fn stamp(t: Timestamp) -> String {
    t.strftime("%Y-%m-%dT%H:%M:%SZ").to_string()
}

pub fn parse_stamp(s: &str) -> Option<Timestamp> {
    s.parse().ok()
}

/// The next run after now, as stored (None: never, or a schedule that no longer parses).
pub fn next_run(expr: &str, tz: &str) -> Option<String> {
    let s = Schedule::parse(expr, tz).ok()?;
    s.next_after(Timestamp::now()).map(stamp)
}

/// The next few runs, with the schedule's own UTC offset, for showing.
pub fn next_runs(expr: &str, tz: &str, n: usize) -> Vec<String> {
    Schedule::parse(expr, tz)
        .map(|s| {
            s.upcoming(Timestamp::now(), n)
                .into_iter()
                .map(|t| zoned(t, tz))
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Deserialize)]
pub struct PreviewIn {
    schedule: String,
    timezone: String,
}

/// `POST /api/schedules/preview` (and `/api/machine/schedules/preview`): checks a
/// schedule and says when it would run next.
pub async fn preview<A: crate::incoming::Manager>(
    _who: A,
    axum::Json(b): axum::Json<PreviewIn>,
) -> ApiResult<axum::Json<Value>> {
    Schedule::parse(&b.schedule, &b.timezone).map_err(ApiError::bad)?;
    Ok(axum::Json(
        json!({ "next_runs": next_runs(&b.schedule, &b.timezone, 5) }),
    ))
}

/// Starts the clock.
pub fn spawn(app: AppRef) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            crate::incoming::run_due(&app, Timestamp::now());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> Timestamp {
        s.parse().unwrap()
    }

    #[test]
    fn schedules_run_in_their_own_time_zone() {
        let s = Schedule::parse("0 9 * * 1-5", "Europe/Amsterdam").unwrap();
        // Friday 12 December 2025, 10:00 in Amsterdam: next is Monday 09:00 (08:00 UTC).
        assert_eq!(
            s.next_after(at("2025-12-12T09:00:00Z")),
            Some(at("2025-12-15T08:00:00Z"))
        );
        // Summer time: 09:00 in Amsterdam is 07:00 UTC.
        assert_eq!(
            s.next_after(at("2025-07-01T00:00:00Z")),
            Some(at("2025-07-01T07:00:00Z"))
        );
        let runs = s.upcoming(at("2025-12-12T09:00:00Z"), 3);
        assert_eq!(runs.len(), 3);
        assert_eq!(runs[2], at("2025-12-17T08:00:00Z"));
    }

    #[test]
    fn bad_schedules_say_why() {
        let err = |e: &str, tz: &str| Schedule::parse(e, tz).err().unwrap_or_default();
        assert!(err("0 9 * *", "UTC").contains("five parts"));
        assert!(err("0 9 * * * *", "UTC").contains("five parts"));
        assert!(err("0 25 * * *", "UTC").contains("isn't a schedule"));
        assert!(err("0 9 * * *", "Mars/Olympus").contains("Unknown time zone"));
        assert!(err("0 9 * * *", "").contains("Unknown time zone"));
        assert!(err("", "UTC").contains("when it runs"));
        assert!(err("* * * * *", "UTC").contains("5 minutes apart"));
        assert!(err("*/2 9 * * *", "UTC").contains("5 minutes apart"));
        assert!(Schedule::parse("*/5 * * * *", "UTC").is_ok());
        assert!(Schedule::parse("  30  7 1 * *  ", "America/New_York").is_ok());
        assert!(Schedule::parse("0 9 * * MON-FRI", "UTC").is_ok());
    }

    #[test]
    fn stamps_round_trip() {
        let t = at("2025-12-15T08:00:00Z");
        assert_eq!(stamp(t), "2025-12-15T08:00:00Z");
        assert_eq!(parse_stamp(&stamp(t)), Some(t));
        // What util::now() writes parses too.
        assert!(parse_stamp(&crate::util::now()).is_some());
        assert_eq!(zoned(t, "Europe/Amsterdam"), "2025-12-15T09:00:00+01:00");
        assert_eq!(local_time(t, "Europe/Amsterdam"), "Mon 15 Dec 09:00");
    }
}
