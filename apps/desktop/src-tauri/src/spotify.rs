//! Spotify's web player (open.spotify.com) as the docked music service: where its view may
//! go and how its player is read and pressed. The view itself is in `music.rs`.
//!
//! Spotify's songs are protected, so playing them takes a web view with the platform's DRM:
//! WKWebView has FairPlay and WebView2 has Widevine and PlayReady. WebKitGTK (Linux) has
//! none, so the page opens there but doesn't play.
//!
//! It's shown as the desktop site. Spotify's phone site would fit the sidebar, but it's a
//! cut-down player: signed in it has no search and no library, and signed out it plays
//! 30-second previews. The desktop site needs 800 px across, which it has when enlarged over
//! the app. In the sidebar's slot it's far narrower, and `COMPACT_CSS` makes one column of it.
//!
//! The player is read from the page's Media Session and its media elements, and pressed
//! through the Media Session's own action handlers (what the keyboard's media keys call),
//! so little here depends on how the page is built.

use tauri::webview::{PageLoadEvent, PageLoadPayload};
use tauri::{Url, Webview};

use crate::music::{may_return_home, open_in_browser};

pub(crate) const HOME: &str = "https://open.spotify.com/";
/// On macOS the view identifies as Safari on a Mac, which is what it amounts to (WKWebView is
/// Safari's engine): by its own name Spotify doesn't know it, and Google refuses sign-in from
/// embedded browsers it doesn't recognise. Elsewhere the web view's own identity is kept: on
/// Windows that's Edge's, which Spotify supports with the DRM that engine has.
#[cfg(target_os = "macos")]
pub(crate) const USER_AGENT: Option<&str> = Some(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
);
#[cfg(not(target_os = "macos"))]
pub(crate) const USER_AGENT: Option<&str> = None;

/// The desktop site in a narrow view (the sidebar's slot): just the Home button, the search
/// box and the page being browsed. The library, the side panel and the player bar are left
/// out, as is the rest of the top bar; the card has the song and its buttons, and the
/// enlarged view has everything. The site's own layout doesn't go below 800 px.
///
/// It leans on the few stable names in Spotify's markup (ids and test ids, not its generated
/// class names). Should those change, the narrow view shows the wide layout cut off, and the
/// enlarged view is unaffected.
const COMPACT_CSS: &str = r#"@media (max-width: 700px) {
  html, body { min-width: 0 !important; min-height: 0 !important; }
  div:has(> #main-view) {
    grid-template-columns: 0 minmax(0, 1fr) 0 !important;
    grid-template-rows: auto auto minmax(0, 1fr) 0 !important;
    column-gap: 0 !important;
    min-height: 0 !important;
    height: 100vh !important;
  }
  #Desktop_LeftSidebar_Id,
  div:has(> #main-view) > div:has(#Desktop_PanelContainer_Id),
  div:has(> #main-view) > div:has(> [data-testid="now-playing-bar"]),
  #global-nav-bar > div:not(:has([data-testid="home-button"])) { display: none !important; }
}"#;

/// Runs in the page before its own scripts, after `music::PAGE_SETUP_JS`. No access to
/// Termlab:
///
/// - Adds `COMPACT_CSS` (as `%COMPACT_CSS%`).
/// - Remembers the Media Session action handlers the page registers (play, pause, next and
///   previous track), so Termlab's buttons can call them.
/// - Remembers the media elements the page plays. Spotify's aren't always part of the
///   document, so they can't be found by looking for them later. A volume set from Termlab
///   is applied to the ones that start afterwards too.
/// - Links that lead away from Spotify open as a new window, which Termlab sends to the
///   default browser. Followed in place, they'd replace the player and stop the music.
///   (Keep the hosts in step with `stays_in_view`.)
/// - Signed out, the page goes to Spotify's sign-in: the player looks like it works without
///   an account, but nothing plays in full then. Not when coming back from the sign-in page,
///   and at most once in a while, so the signed-out site can still be reached and a sign-in
///   that didn't take can't loop.
const HOOKS_JS: &str = r#"(() => {
  const t = (window.__termlab = { media: new Set(), handlers: {}, volume: null });

  const compact = () => {
    if (document.getElementById("termlab-compact")) return;
    const style = document.createElement("style");
    style.id = "termlab-compact";
    style.textContent = %COMPACT_CSS%;
    (document.head || document.documentElement).appendChild(style);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", compact);
  else compact();

  try {
    const set = MediaSession.prototype.setActionHandler;
    MediaSession.prototype.setActionHandler = function (action, handler) {
      if (typeof handler === "function") t.handlers[action] = handler;
      else delete t.handlers[action];
      return set.apply(this, arguments);
    };
  } catch (e) {}
  try {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      t.media.add(this);
      if (t.volume !== null) {
        this.volume = t.volume;
        this.muted = t.volume === 0;
      }
      return play.apply(this, arguments);
    };
  } catch (e) {}

  const stays = (host) =>
    ["spotify.com", "google.com", "facebook.com"].some((d) => host === d || host.endsWith("." + d)) ||
    host.startsWith("accounts.google.") ||
    host === "accounts.youtube.com" ||
    host === "appleid.apple.com";
  window.addEventListener("click", (e) => {
    const a = e.target instanceof Element && e.target.closest("a[href]");
    if (!a || a.target === "_blank") return;
    let url;
    try { url = new URL(a.href, location.href); } catch (err) { return; }
    if (!/^https?:$/.test(url.protocol) || stays(url.hostname)) return;
    a.target = "_blank";
    a.rel = "noopener";
  }, true);

  const signIn = () => {
    try {
      if (location.hostname !== "open.spotify.com") return;
      // The page's own account of who is using it.
      const config = document.getElementById("appServerConfig");
      if (!config || JSON.parse(atob(config.textContent.trim())).isAnonymous !== true) return;
      const nav = performance.getEntriesByType("navigation")[0];
      if (nav && nav.type === "back_forward") return;
      const last = Number(sessionStorage.getItem("termlab-sign-in") || 0);
      if (Date.now() - last < 30000) return;
      sessionStorage.setItem("termlab-sign-in", String(Date.now()));
      location.replace("https://accounts.spotify.com/login?continue=" + encodeURIComponent(location.href));
    } catch (e) {}
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", signIn);
  else signIn();
})();"#;

/// The script to run in the page before its own.
pub(crate) fn hooks_js() -> String {
    let css = serde_json::to_string(COMPACT_CSS).unwrap_or_else(|_| "\"\"".into());
    HOOKS_JS.replace("%COMPACT_CSS%", &css)
}

/// Whether the view may load `url`. This is asked for the page and for every frame inside it
/// alike (WebKit reports both, and they can't be told apart here), and Spotify's pages have
/// frames from other sites (sign-in checks, adverts on free accounts), so any https address
/// may load. A *page* that leaves Spotify is dealt with in `page_loaded`.
pub(crate) fn may_navigate(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "about" | "blob")
}

/// Pages the view itself may be on: Spotify, and signing in with Google, Facebook or Apple.
fn stays_in_view(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let host = url.host_str().unwrap_or_default();
    let ok = |domain: &str| host == domain || host.ends_with(&format!(".{domain}"));
    ok("spotify.com")
        || ok("google.com")
        || ok("facebook.com")
        // Regional Google sign-in hosts (google.nl, google.co.uk, …).
        || host.starts_with("accounts.google.")
        || host == "accounts.youtube.com"
        || host == "appleid.apple.com"
}

/// A page for signing in (or for the account), rather than the player.
pub(crate) fn signing_in(url: &Url) -> bool {
    stays_in_view(url) && url.host_str() != Some("open.spotify.com")
}

/// The view's page left Spotify (a link the page followed itself, or a redirect): that
/// address opens in the default browser and the view returns to Spotify.
pub(crate) fn page_loaded(view: &Webview, payload: &PageLoadPayload<'_>) {
    let url = payload.url();
    if matches!(payload.event(), PageLoadEvent::Started)
        && matches!(url.scheme(), "https" | "http")
        && !stays_in_view(url)
        && may_return_home()
        && let Ok(home) = HOME.parse()
    {
        open_in_browser(url.as_str());
        let _ = view.navigate(home);
    }
}

/// The start of the scripts below. `media`: the media elements the page has played (see
/// `HOOKS_JS`) and any in the document; `sounding`: the ones running now; `ms`: the Media
/// Session; `playing`: whether a song plays.
const PLAYER_JS: &str = r#"  const t = window.__termlab || {};
  const ms = navigator.mediaSession;
  const media = Array.from(new Set([...(t.media || []), ...document.querySelectorAll("video, audio")]));
  const sounding = media.filter((m) => !m.paused && !m.ended);
  // What the page says it's doing, when it says; otherwise whether any of its media runs.
  const said = ms ? ms.playbackState : "none";
  const playing = said === "playing" || (said !== "paused" && sounding.length > 0);"#;

/// What the page's Media Session reports (the same data macOS shows in Now Playing).
const STATE_JS: &str = r#"(() => {
%PLAYER%
  const md = ms && ms.metadata;
  if (!md || !md.title) return null;
  // The largest cover (the last one when the sizes aren't given).
  let artwork = null;
  let best = -1;
  for (const a of md.artwork || []) {
    const size = parseInt(String(a.sizes || ""), 10) || 0;
    if (a.src && size >= best) {
      best = size;
      artwork = String(a.src);
    }
  }
  const m = sounding[0] || media[media.length - 1];
  const volume = m ? (m.muted ? 0 : Math.round(m.volume * 100)) : null;
  return {
    title: String(md.title),
    artist: String(md.artist || ""),
    artwork,
    playing,
    volume: Number.isFinite(volume) ? volume : null,
  };
})()"#;

/// JavaScript whose value is what's playing (or null).
pub(crate) fn state_js() -> String {
    STATE_JS.replace("%PLAYER%", PLAYER_JS)
}

/// Sets the volume (0 to 100) of what plays now and, through `HOOKS_JS`, of what starts later.
pub(crate) fn volume_js(level: u32) -> String {
    format!(
        r#"(() => {{
  const n = {level};
  const t = window.__termlab;
  if (t) t.volume = n / 100;
  const media = new Set([...(t ? t.media : []), ...document.querySelectorAll("video, audio")]);
  media.forEach((m) => {{ m.volume = n / 100; m.muted = n === 0; }});
}})()"#
    )
}

/// A playback action, by name. In order of preference: the page's Media Session handler,
/// the desktop layout's button, the media itself.
const CONTROL_JS: &str = r#"((action) => {
%PLAYER%
  const call = (name) => {
    const h = t.handlers && t.handlers[name];
    if (typeof h !== "function") return false;
    try { h({ action: name }); return true; } catch (e) { return false; }
  };
  const press = (id) => {
    const b = document.querySelector('[data-testid="' + id + '"]');
    if (b) b.click();
    return !!b;
  };
  if (action === "pause") {
    if (playing && !call("pause")) sounding.forEach((m) => m.pause());
  } else if (action === "playPause") {
    if (!call(playing ? "pause" : "play") && !press("control-button-playpause")) {
      const m = sounding[0] || media[media.length - 1];
      if (m) { if (m.paused) m.play(); else m.pause(); }
    }
  } else if (action === "next") {
    call("nexttrack") || press("control-button-skip-forward");
  } else if (action === "previous") {
    call("previoustrack") || press("control-button-skip-back");
  }
})"#;

/// JavaScript for a playback action in the docked page.
pub(crate) fn control_js(action: &str) -> Option<String> {
    if !matches!(action, "playPause" | "pause" | "next" | "previous") {
        return None;
    }
    Some(format!(
        "{}(\"{action}\")",
        CONTROL_JS.replace("%PLAYER%", PLAYER_JS)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_view_stays_on_spotify_and_sign_in() {
        let stays = |u: &str| stays_in_view(&u.parse().unwrap());
        assert!(stays("https://open.spotify.com/playlist/abc"));
        assert!(stays("https://accounts.spotify.com/en/login"));
        assert!(stays("https://challenge.spotify.com/c/x"));
        assert!(stays("https://accounts.google.com/o/oauth2/v2/auth"));
        assert!(stays("https://accounts.google.nl/accounts/SetSID"));
        assert!(stays("https://www.facebook.com/login.php"));
        assert!(stays("https://appleid.apple.com/auth/authorize"));
        assert!(!stays("http://open.spotify.com/"));
        assert!(!stays("https://example.com/"));
        assert!(!stays("https://spotify.com.evil.example/"));
        assert!(!stays("https://notspotify.com/"));
    }

    #[test]
    fn sign_in_pages_are_told_from_the_player() {
        let signing_in = |u: &str| signing_in(&u.parse().unwrap());
        assert!(signing_in(
            "https://accounts.spotify.com/en-GB/login?continue=x"
        ));
        assert!(signing_in("https://challenge.spotify.com/c/x"));
        assert!(signing_in("https://accounts.google.com/o/oauth2/v2/auth"));
        assert!(!signing_in("https://open.spotify.com/track/abc"));
        assert!(!signing_in("https://example.com/"));
    }

    #[test]
    fn frames_load_over_https_only() {
        let may = |u: &str| may_navigate(&u.parse().unwrap());
        assert!(may("https://open.spotify.com/"));
        assert!(may("https://www.google.com/recaptcha/api2/anchor"));
        assert!(may("about:blank"));
        assert!(!may("http://open.spotify.com/"));
        assert!(!may("spotify:track:abc"));
        assert!(!may("javascript:alert(1)"));
    }

    #[test]
    fn scripts_are_complete() {
        let js = control_js("next").unwrap();
        assert!(js.ends_with("(\"next\")"));
        for js in [js, state_js()] {
            assert!(js.contains("const media ="));
            assert!(!js.contains("%PLAYER%"));
        }
        let hooks = hooks_js();
        assert!(hooks.contains(r#"style.textContent = "@media (max-width: 700px)"#));
        assert!(!hooks.contains("%COMPACT_CSS%"));
        assert!(control_js("\"); alert(1); (\"").is_none());
    }
}
