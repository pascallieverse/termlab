//! YouTube Music (music.youtube.com) as the docked music service: where its view may go and
//! how its player is read and pressed. The view itself is in `music.rs`.

use tauri::webview::{PageLoadEvent, PageLoadPayload};
use tauri::{Url, Webview};

use crate::music::{may_return_home, open_in_browser};

pub(crate) const HOME: &str = "https://music.youtube.com/";
/// The view identifies as Safari on an iPhone, for two reasons. YouTube Music picks its
/// layout from the browser's identity: a phone gets the mobile layout, which is made for a
/// column as narrow as the sidebar (a desktop browser gets the desktop layout at any width).
/// And Google refuses sign-in from embedded browsers it doesn't recognise; this view is
/// Safari's own engine (WKWebView), so presenting it as Safari is accurate enough for that.
pub(crate) const USER_AGENT: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

/// Hosts the view may navigate to (YouTube Music and Google sign-in).
fn allowed_in_window(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let host = url.host_str().unwrap_or_default();
    let ok = |domain: &str| host == domain || host.ends_with(&format!(".{domain}"));
    ok("youtube.com")
        || ok("google.com")
        || ok("gstatic.com")
        || ok("googleusercontent.com")
        || ok("ytimg.com")
        || ok("youtube-nocookie.com")
        // Regional Google sign-in / consent hosts (google.nl, google.co.uk, …).
        || host.starts_with("accounts.google.")
        || host.starts_with("consent.google.")
        || host.starts_with("consent.youtube.")
}

/// Whether the view may load `url`. Anything outside YouTube Music and Google sign-in opens
/// in the default browser instead.
pub(crate) fn may_navigate(url: &Url) -> bool {
    if allowed_in_window(url) {
        return true;
    }
    if matches!(url.scheme(), "https" | "http") {
        open_in_browser(url.as_str());
    }
    false
}

/// A page on regular YouTube that isn't part of signing in. The view can end up there after
/// a Google sign-in or through a link, and it's meant to stay on YouTube Music.
fn strayed_to_youtube(url: &Url) -> bool {
    let on_youtube = matches!(
        url.host_str(),
        Some("www.youtube.com" | "youtube.com" | "m.youtube.com")
    );
    let signing_in = ["/signin", "/accounts", "/logout"]
        .iter()
        .any(|p| url.path().starts_with(p));
    on_youtube && !signing_in
}

/// Brings a view that ended up on regular YouTube back to YouTube Music.
pub(crate) fn page_loaded(view: &Webview, payload: &PageLoadPayload<'_>) {
    if matches!(payload.event(), PageLoadEvent::Finished)
        && strayed_to_youtube(payload.url())
        && may_return_home()
        && let Ok(home) = HOME.parse()
    {
        let _ = view.navigate(home);
    }
}

/// Sets the volume (0 to 100). Uses the page's own player when it has one, so the level
/// carries over to the next song, and sets the media directly as well.
pub(crate) fn volume_js(level: u32) -> String {
    format!(
        r#"(() => {{
  const n = {level};
  const p = document.getElementById("movie_player");
  if (p && typeof p.setVolume === "function") {{
    if (n > 0 && typeof p.unMute === "function") p.unMute();
    p.setVolume(n);
  }}
  document.querySelectorAll("video, audio").forEach((m) => {{ m.volume = n / 100; m.muted = n === 0; }});
}})()"#
    )
}

/// What the page's Media Session reports (the same data macOS shows in Now Playing).
pub(crate) const STATE_JS: &str = r#"(() => {
  const md = navigator.mediaSession && navigator.mediaSession.metadata;
  if (!md || !md.title) return null;
  const v = document.querySelector("video");
  const art = Array.from(md.artwork || []);
  // The page's player has its own volume (it re-applies it to every song).
  const p = document.getElementById("movie_player");
  let volume = null;
  if (p && typeof p.getVolume === "function") {
    volume = typeof p.isMuted === "function" && p.isMuted() ? 0 : Number(p.getVolume());
  } else if (v) {
    volume = v.muted ? 0 : Math.round(v.volume * 100);
  }
  return {
    title: String(md.title),
    artist: String(md.artist || ""),
    artwork: art.length ? String(art[art.length - 1].src) : null,
    playing: !!v && !v.paused,
    volume: Number.isFinite(volume) ? volume : null,
  };
})()"#;

const PLAY_PAUSE_JS: &str = r##"(() => {
  const b = document.querySelector("ytmusic-player-bar #play-pause-button, #play-pause-button, .play-pause-button");
  if (b) return void b.click();
  const m = document.querySelector("video, audio");
  if (m) { if (m.paused) m.play(); else m.pause(); }
})()"##;

const SKIP_NEXT_JS: &str = r#"(() => {
  const b = document.querySelector(".next-button, [aria-label='Next'], [aria-label='Next song']");
  if (b) b.click();
  else document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", keyCode: 75, which: 75, bubbles: true }));
})()"#;

const SKIP_PREVIOUS_JS: &str = r#"(() => {
  const b = document.querySelector(".previous-button, [aria-label='Previous'], [aria-label='Previous song']");
  if (b) b.click();
  else document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", code: "KeyJ", keyCode: 74, which: 74, bubbles: true }));
})()"#;

/// JavaScript for a playback action in the docked page.
pub(crate) fn control_js(action: &str) -> Option<&'static str> {
    Some(match action {
        // The page's own play/pause button (pressing it works in every layout, visible or
        // not); only without one, the media itself.
        "playPause" => PLAY_PAUSE_JS,
        "pause" => {
            r#"document.querySelectorAll("video, audio").forEach((m) => { if (!m.paused) m.pause(); })"#
        }
        // Next and previous: the page's own button when the layout has one, else its
        // keyboard shortcut (j: previous, k: next).
        "next" => SKIP_NEXT_JS,
        "previous" => SKIP_PREVIOUS_JS,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::allowed_in_window;

    fn ok(u: &str) -> bool {
        allowed_in_window(&u.parse().unwrap())
    }

    #[test]
    fn notices_when_the_view_strays_to_regular_youtube() {
        let strayed = |u: &str| super::strayed_to_youtube(&u.parse().unwrap());
        assert!(strayed("https://www.youtube.com/"));
        assert!(strayed("https://www.youtube.com/watch?v=abc"));
        assert!(strayed("https://m.youtube.com/feed/subscriptions"));
        // YouTube Music itself, and the steps of signing in, are left alone.
        assert!(!strayed("https://music.youtube.com/watch?v=abc"));
        assert!(!strayed(
            "https://www.youtube.com/signin?action_handle_signin=true&next=x"
        ));
        assert!(!strayed("https://accounts.youtube.com/accounts/SetSID"));
        assert!(!strayed("https://accounts.google.com/v3/signin/identifier"));
    }

    #[test]
    fn stays_on_youtube_music_and_google_sign_in() {
        assert!(ok("https://music.youtube.com/watch?v=abc"));
        assert!(ok("https://accounts.google.com/v3/signin/identifier"));
        assert!(ok("https://accounts.google.nl/accounts/SetSID"));
        assert!(ok("https://consent.youtube.com/m?continue=x"));
        assert!(!ok("http://music.youtube.com/"));
        assert!(!ok("https://example.com/"));
        assert!(!ok("https://youtube.com.evil.example/"));
    }
}
