//! A music service docked in the sidebar: YouTube Music or Spotify (the one chosen in
//! Settings), as the service's own site in a child webview of the main window, placed over a
//! slot the frontend measures. (An iframe can't do this: YouTube Music refuses to be framed.)
//! The user signs in there and uses it as usual; the sidebar also shows what's playing and
//! has play/pause/next.
//!
//! YouTube Music is shown as its phone site, which fits the sidebar. Spotify is shown as its
//! desktop site, which needs 800 px across when enlarged over the app; in the sidebar's slot
//! it gets a one-column layout of Termlab's making (see `spotify.rs`).
//!
//! The page is remote content, so it has no access to Termlab's commands (Tauri rejects IPC
//! from remote origins unless a capability grants it, and none does). Termlab only reads the
//! page's Media Session metadata and presses its player controls, via `eval`.
//!
//! What differs per service (its address, where its view may go, how its player is read and
//! pressed) is in `ytmusic.rs` and `spotify.rs`.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::webview::{PageLoadPayload, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl};

use crate::{spotify, ytmusic};

const MAIN_WINDOW: &str = "main";

/// Runs in the docked page before its own scripts. Four adjustments, no access to Termlab:
///
/// - The page always counts as visible. YouTube Music's mobile site pauses when its page
///   goes to the background (the card collapsed, the window covered or minimised); as a
///   music player docked in a desktop app, it should keep playing, as the desktop site does.
/// - The page always counts as held upright. YouTube Music's mobile site goes fullscreen when
///   a phone is turned on its side while a song's page is open, and it decides that from the
///   shape of its view: the sidebar slot is wider than it is tall, so moving a playing song
///   there from the enlarged (phone-shaped) view took over the whole screen. Fullscreen
///   itself isn't blocked.
/// - No browser right-click menu (Open Link in New Window, Download Image, Reload, …) except
///   in text fields and on selected text. The page's own menus still open: they run first,
///   and only the native one is cancelled.
/// - No scrollbars (scrolling still works): they'd take a fair share of a view this small.
///   `scrollbar-width` is the standard property, which current WebKit obeys over
///   `::-webkit-scrollbar` wherever a page sets the standard ones; both are set, in the page
///   and in every shadow root it creates.
const PAGE_SETUP_JS: &str = r#"(() => {
  try {
    const visible = { hidden: false, webkitHidden: false, visibilityState: "visible", webkitVisibilityState: "visible" };
    for (const [name, value] of Object.entries(visible)) {
      Object.defineProperty(Document.prototype, name, { configurable: true, get: () => value });
    }
    for (const type of ["visibilitychange", "webkitvisibilitychange"]) {
      window.addEventListener(type, (e) => e.stopImmediatePropagation(), true);
    }
  } catch (e) {}

  try {
    const matchMedia = window.matchMedia;
    window.matchMedia = function (query) {
      // Never landscape, always portrait; the rest of the query is left as it is.
      const upright = String(query)
        .replace(/\(\s*orientation\s*:\s*landscape\s*\)/gi, "(max-width: 0px)")
        .replace(/\(\s*orientation\s*:\s*portrait\s*\)/gi, "(min-width: 0px)");
      return matchMedia.call(window, upright);
    };
  } catch (e) {}

  window.addEventListener("contextmenu", (e) => {
    const t = e.target;
    const field = t instanceof Element && (t.closest("input, textarea") || t.isContentEditable);
    const sel = window.getSelection();
    const selected = sel && !sel.isCollapsed && sel.toString().trim() !== "";
    if (!field && !selected) e.preventDefault();
  });

  const css = "*{scrollbar-width:none!important}::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}";
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      const root = attach.call(this, init);
      try { root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]; } catch (e) {}
      return root;
    };
  } catch (e) {}
  const add = () => {
    if (document.getElementById("termlab-style")) return;
    const style = document.createElement("style");
    style.id = "termlab-style";
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", add);
  else add();
})();"#;

type CmdResult<T> = Result<T, String>;

/// The music service a command is about. Each has a view of its own; the frontend keeps only
/// the chosen one open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Service {
    Ytm,
    Spotify,
}

impl Service {
    /// The label of the service's webview.
    fn label(self) -> &'static str {
        match self {
            Service::Ytm => "ytmusic",
            Service::Spotify => "spotify",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Service::Ytm => "YouTube Music",
            Service::Spotify => "Spotify",
        }
    }

    /// What the view says it is, or None for the web view's own identity.
    fn user_agent(self) -> Option<&'static str> {
        match self {
            Service::Ytm => Some(ytmusic::USER_AGENT),
            Service::Spotify => spotify::USER_AGENT,
        }
    }

    fn home(self) -> CmdResult<Url> {
        let home = match self {
            Service::Ytm => ytmusic::HOME,
            Service::Spotify => spotify::HOME,
        };
        home.parse().map_err(|e| format!("{e}"))
    }

    /// Whether the view may load `url` (main frame or a frame inside the page).
    fn may_navigate(self, url: &Url) -> bool {
        match self {
            Service::Ytm => ytmusic::may_navigate(url),
            Service::Spotify => spotify::may_navigate(url),
        }
    }

    fn page_loaded(self, view: &Webview, payload: &PageLoadPayload<'_>) {
        match self {
            Service::Ytm => ytmusic::page_loaded(view, payload),
            Service::Spotify => spotify::page_loaded(view, payload),
        }
    }

    /// Whether `url` is a page for signing in to the service (shown enlarged).
    fn signing_in(self, url: &Url) -> bool {
        match self {
            Service::Ytm => false,
            Service::Spotify => spotify::signing_in(url),
        }
    }

    /// JavaScript whose value is what's playing, as a `NowPlaying` (or null).
    fn state_js(self) -> String {
        match self {
            Service::Ytm => ytmusic::STATE_JS.to_owned(),
            Service::Spotify => spotify::state_js(),
        }
    }

    fn volume_js(self, level: u32) -> String {
        match self {
            Service::Ytm => ytmusic::volume_js(level),
            Service::Spotify => spotify::volume_js(level),
        }
    }

    /// JavaScript for a playback action, or None for an action that doesn't exist.
    fn control_js(self, action: &str) -> Option<String> {
        match self {
            Service::Ytm => ytmusic::control_js(action).map(str::to_owned),
            Service::Spotify => spotify::control_js(action),
        }
    }
}

/// Whether another automatic return to a service's home is allowed: a few per minute, so a
/// page that keeps redirecting away can't cause a loop.
pub(crate) fn may_return_home() -> bool {
    use std::time::Instant;
    static RECENT: std::sync::Mutex<Vec<Instant>> = std::sync::Mutex::new(Vec::new());
    let Ok(mut recent) = RECENT.lock() else {
        return false;
    };
    let now = Instant::now();
    recent.retain(|t| now.duration_since(*t) < Duration::from_secs(60));
    if recent.len() >= 3 {
        return false;
    }
    recent.push(now);
    true
}

pub(crate) fn open_in_browser(url: &str) {
    let _ = crate::commands::open_url(url);
}

/// Where the frontend wants the page, in CSS pixels from the window's top-left corner.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct DockRect {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

/// Shows the service's site over `rect` of the main window at `zoom` (below 1 shrinks the
/// page to fit a slot narrower than its layout). The view is created on first use and then only moved, so music
/// keeps playing.
#[tauri::command]
pub async fn music_dock(
    app: AppHandle,
    service: Service,
    rect: DockRect,
    zoom: f64,
) -> CmdResult<()> {
    let ok = [rect.x, rect.y, rect.width, rect.height, zoom]
        .iter()
        .all(|v| v.is_finite())
        && rect.width >= 40.0
        && rect.height >= 40.0;
    if !ok {
        return Err("invalid dock position".into());
    }
    // `rect` is in the page's CSS pixels, but the docked view is positioned in the window's
    // content view, and the two don't share an origin: see `page_origin`.
    let (dx, dy) = page_origin(&app).await;
    let position = LogicalPosition::new((rect.x + dx).max(0.0), (rect.y + dy).max(0.0));
    let size = LogicalSize::new(rect.width, rect.height);
    let view = match app.get_webview(service.label()) {
        Some(view) => {
            // Apply the complete rectangle at once. Separate position/size updates
            // read back native bounds between calls, which can shift the view on macOS.
            view.set_bounds(Rect {
                position: position.into(),
                size: size.into(),
            })
            .map_err(|e| e.to_string())?;
            view
        }
        None => {
            let window = app
                .get_window(MAIN_WINDOW)
                .ok_or("Termlab's window isn't open")?;
            let builder =
                WebviewBuilder::new(service.label(), WebviewUrl::External(service.home()?))
                    .initialization_script(PAGE_SETUP_JS);
            let builder = match service.user_agent() {
                Some(user_agent) => builder.user_agent(user_agent),
                None => builder,
            };
            let builder = match service {
                Service::Ytm => builder,
                Service::Spotify => builder.initialization_script(spotify::hooks_js()),
            };
            let builder = builder
                .on_page_load(move |view, payload| service.page_loaded(&view, &payload))
                // Links meant for a new tab (and "Open Link in New Window") go to the
                // default browser; the docked view never opens windows of its own.
                .on_new_window(|url, _| {
                    if matches!(url.scheme(), "https" | "http") {
                        open_in_browser(url.as_str());
                    }
                    tauri::webview::NewWindowResponse::Deny
                })
                .on_navigation(move |url| service.may_navigate(url));
            window
                .add_child(builder, position, size)
                .map_err(|e| format!("couldn't open {}: {e}", service.name()))?
        }
    };
    view.set_zoom(zoom.clamp(0.3, 1.5))
        .map_err(|e| e.to_string())?;
    view.show().map_err(|e| e.to_string())
}

/// Where Termlab's page starts inside the window's content view, in logical pixels.
///
/// Termlab's own view spans the whole window, title bar included (with several views in a
/// window, Tauri sizes the main one to the full window), and macOS moves the *page* down by
/// the title bar's height so it isn't hidden behind it. So page coordinates are below view
/// coordinates by that inset, which is the difference between the view's height and the
/// page's viewport height. Measured each time: it's zero in fullscreen.
pub(crate) async fn page_origin(app: &AppHandle) -> (f64, f64) {
    static LAST_INSET: std::sync::Mutex<f64> = std::sync::Mutex::new(0.0);
    let last = || LAST_INSET.lock().map(|v| *v).unwrap_or(0.0);
    let Some(main) = app.get_webview(MAIN_WINDOW) else {
        return (0.0, last());
    };
    let scale = main.window().scale_factor().unwrap_or(1.0);
    let Ok(bounds) = main.bounds() else {
        return (0.0, last());
    };
    let origin = bounds.position.to_logical::<f64>(scale);
    let view_height = bounds.size.to_logical::<f64>(scale).height;
    let inset = match eval_json(&main, "window.innerHeight")
        .await
        .and_then(|v| v.parse::<f64>().ok())
    {
        Some(viewport_height) => top_inset(view_height, viewport_height),
        None => last(),
    };
    if let Ok(mut v) = LAST_INSET.lock() {
        *v = inset;
    }
    (origin.x, origin.y + inset)
}

/// The page's top inset: how much shorter its viewport is than its view. Anything implausible
/// (a zoomed page, a view mid-resize) counts as none.
fn top_inset(view_height: f64, viewport_height: f64) -> f64 {
    let inset = view_height - viewport_height;
    if (0.0..=120.0).contains(&inset) {
        inset
    } else {
        0.0
    }
}

/// Runs `js` in `view` and returns its result as JSON (None if it doesn't answer in time).
pub(crate) async fn eval_json(view: &Webview, js: &str) -> Option<String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = std::sync::Mutex::new(Some(tx));
    view.eval_with_callback(js, move |json| {
        if let Some(tx) = tx.lock().ok().and_then(|mut t| t.take()) {
            let _ = tx.send(json);
        }
    })
    .ok()?;
    tokio::time::timeout(Duration::from_millis(400), rx)
        .await
        .ok()?
        .ok()
}

/// Sets the docked page's volume (0 to 100).
#[tauri::command]
pub async fn music_volume(app: AppHandle, service: Service, volume: f64) -> CmdResult<()> {
    let Some(view) = app.get_webview(service.label()) else {
        return Ok(());
    };
    if !volume.is_finite() {
        return Err("invalid volume".into());
    }
    let level = volume.clamp(0.0, 100.0).round() as u32;
    view.eval(service.volume_js(level))
        .map_err(|e| e.to_string())
}

/// Moves the docked page: back one page, to the service's home, or reloads it.
#[tauri::command]
pub async fn music_navigate(app: AppHandle, service: Service, action: String) -> CmdResult<()> {
    let Some(view) = app.get_webview(service.label()) else {
        return Ok(());
    };
    match action.as_str() {
        "home" => view.navigate(service.home()?).map_err(|e| e.to_string()),
        "back" => view.eval("history.back()").map_err(|e| e.to_string()),
        "reload" => view.reload().map_err(|e| e.to_string()),
        other => Err(format!("unknown action {other}")),
    }
}

/// Takes the page out of view. It is moved outside the window rather than hidden: a hidden
/// view's page counts as being in the background, and it should carry on as it is.
#[tauri::command]
pub async fn music_hide(app: AppHandle, service: Service) -> CmdResult<()> {
    match app.get_webview(service.label()) {
        Some(view) => view
            .set_position(LogicalPosition::new(-20_000.0, -20_000.0))
            .map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// Closes the service's view, which stops its music. For the service that isn't chosen (any
/// more): the sign-in stays, so choosing it again only loads its page anew.
#[tauri::command]
pub async fn music_close(app: AppHandle, service: Service) -> CmdResult<()> {
    match app.get_webview(service.label()) {
        Some(view) => view.close().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// Whether the docked page is one for signing in to the service. The frontend shows those
/// enlarged.
#[tauri::command]
pub async fn music_signing_in(app: AppHandle, service: Service) -> CmdResult<bool> {
    Ok(app
        .get_webview(service.label())
        .and_then(|view| view.url().ok())
        .is_some_and(|url| service.signing_in(&url)))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NowPlaying {
    pub title: String,
    pub artist: String,
    pub artwork: Option<String>,
    pub playing: bool,
    /// The player's volume, 0 to 100 (0 when muted).
    #[serde(default)]
    pub volume: Option<f64>,
}

/// What's playing in the docked service, or null when it hasn't been opened or nothing has
/// played.
#[tauri::command]
pub async fn music_state(app: AppHandle, service: Service) -> CmdResult<Option<NowPlaying>> {
    let Some(w) = app.get_webview(service.label()) else {
        return Ok(None);
    };
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = std::sync::Mutex::new(Some(tx));
    w.eval_with_callback(service.state_js(), move |json| {
        if let Some(tx) = tx.lock().ok().and_then(|mut t| t.take()) {
            let _ = tx.send(json);
        }
    })
    .map_err(|e| e.to_string())?;
    match tokio::time::timeout(Duration::from_secs(2), rx).await {
        Ok(Ok(json)) => Ok(serde_json::from_str(&json).ok().flatten()),
        _ => Ok(None),
    }
}

/// Controls playback in the docked page: "playPause", "pause", "next" or "previous".
#[tauri::command]
pub async fn music_control(app: AppHandle, service: Service, action: String) -> CmdResult<()> {
    let Some(w) = app.get_webview(service.label()) else {
        return Ok(());
    };
    let js = service
        .control_js(&action)
        .ok_or_else(|| format!("unknown action {action}"))?;
    w.eval(js).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_inset_is_the_title_bar() {
        // Measured on macOS 26: a 900 px view whose page is 868 px tall.
        assert_eq!(top_inset(900.0, 868.0), 32.0);
        // Fullscreen: no title bar.
        assert_eq!(top_inset(900.0, 900.0), 0.0);
        // Implausible values are ignored.
        assert_eq!(top_inset(900.0, 1200.0), 0.0);
        assert_eq!(top_inset(900.0, 300.0), 0.0);
    }

    #[test]
    fn services_are_named_as_the_frontend_names_them() {
        let parse = |s: &str| serde_json::from_str::<Service>(s).ok();
        assert_eq!(parse(r#""ytm""#), Some(Service::Ytm));
        assert_eq!(parse(r#""spotify""#), Some(Service::Spotify));
        assert_eq!(parse(r#""other""#), None);
    }

    #[test]
    fn every_service_knows_the_playback_actions() {
        for service in [Service::Ytm, Service::Spotify] {
            for action in ["playPause", "pause", "next", "previous"] {
                assert!(service.control_js(action).is_some(), "{service:?} {action}");
            }
            assert!(service.control_js("eject").is_none());
            assert!(service.home().is_ok());
        }
    }
}
