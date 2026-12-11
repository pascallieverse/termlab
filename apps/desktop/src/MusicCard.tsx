import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api, type DockedMusicState, type MusicService } from "./api";
import { TruncatedText } from "./TruncatedText";
import { Icon } from "./ui";

// Music for the sidebar, two ways:
//  - A music service itself, docked: YouTube Music or Spotify, whichever is chosen in
//    Settings. The app places a separate web view (the service's own site, where you sign
//    in) over a slot of Termlab's. It can't be an iframe: YouTube Music refuses to be
//    framed. The page has no access to Termlab. It shows in a slot in this card, or
//    enlarged over the app. YouTube Music is its phone site in both; Spotify is its desktop
//    site, which Termlab lays out as one narrow column when it's in the card (spotify.rs).
//  - Stations, through YouTube's embeddable player (privacy-enhanced domain), driven with
//    the player's postMessage protocol. It's in a web view of its own too, placed over the
//    card's player slot: YouTube refuses embeds from Termlab's page (error 153; see
//    station.rs). No YouTube script runs in Termlab's window.

const YT_ORIGIN = "https://www.youtube-nocookie.com";
const ENABLED_KEY = "termlab.music";
const SOURCE_KEY = "termlab.music.source";
const OPEN_KEY = "termlab.music.open";
const VOLUME_KEY = "termlab.music.volume";
const STATION_KEY = "termlab.music.station";
const BIG_ART_KEY = "termlab.music.bigArt";
const SERVICE_KEY = "termlab.music.service";
/** The docked page is drawn at this scale in the card: laid out about 1.6x wider than the
 *  slot (roughly a phone's width) and shrunk to fit. */
const DOCK_ZOOM = 0.62;
/** After a station starts, the service still playing means "not paused yet", not "you pressed play there". */
const STATION_SETTLE_MS = 4000;

export type { MusicService };

/**
 * Each service's name, in full and as short as its tab needs. `minWidth`: the service is a
 * desktop site, and this is the width its full layout needs. Its enlarged view is wide
 * instead of phone-shaped, and shrinks the page when it has less room than that.
 */
export const MUSIC_SERVICES: Record<MusicService, { name: string; tab: string; minWidth?: number }> = {
  ytm: { name: "YouTube Music", tab: "YT Music" },
  spotify: { name: "Spotify", tab: "Spotify", minWidth: 800 },
};

/** The card's two players: the docked service, or the stations. */
type MusicTab = "service" | "stations";

/**
 * The docked page is a native view drawn above Termlab's own interface, so it must step aside
 * for anything of Termlab's that would be on top of it: any dialog or the command palette,
 * and menus or tooltips that overlap it.
 */
function isCovered(slot: DOMRect): boolean {
  if (document.querySelector('[role="dialog"]:not([data-music-host]), #pal-list')) return true;
  for (const el of document.querySelectorAll('[role="menu"], [role="tooltip"]')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.left < slot.right && r.right > slot.left && r.top < slot.bottom && r.bottom > slot.top) {
      return true;
    }
  }
  return false;
}

/**
 * Keeps a native web view over `slot`, or out of view when it shouldn't show there: not
 * wanted, covered by something of Termlab's, too small or partly outside the window.
 * `apply` does the native call (null: out of view). Calls are serialized, so a stale one
 * can't cover a menu or a closed card. Returns the chain, for a last call on unmount.
 */
function useNativePlacement(
  show: boolean,
  slot: RefObject<HTMLElement | null>,
  minSize: number,
  apply: (rect: DOMRect | null) => Promise<unknown>,
  onCovered: (covered: boolean) => void,
  onError: (e: unknown) => void,
  deps: unknown[],
) {
  const placement = useRef<Promise<unknown>>(Promise.resolve());
  const callbacks = useRef({ apply, onCovered, onError });
  callbacks.current = { apply, onCovered, onError };
  useEffect(() => {
    let cancelled = false;
    let revision = 0;
    let last = "";
    const place = () => {
      const r = slot.current?.getBoundingClientRect();
      const hide = !show || !r || isCovered(r) || r.width < minSize || r.height < minSize
        || r.top < 0 || r.left < 0 || r.bottom > window.innerHeight || r.right > window.innerWidth;
      const key = hide ? "hidden" : [r.left, r.top, r.width, r.height].map(Math.round).join(",");
      if (key === last) return;
      last = key;
      const current = ++revision;
      callbacks.current.onCovered(!!hide);
      placement.current = placement.current.catch(() => {}).then(async () => {
        if (cancelled || current !== revision) return;
        try {
          await callbacks.current.apply(hide || !r ? null : r);
        } catch (e) {
          if (!cancelled && current === revision) {
            last = ""; // Allow a later placement to retry.
            callbacks.current.onError(e);
          }
        }
      });
    };
    place();
    const observer = new ResizeObserver(place);
    if (slot.current) observer.observe(slot.current);
    // Position and covering menus can change without resizing the slot.
    const timer = setInterval(place, 120);
    window.addEventListener("resize", place);
    return () => {
      cancelled = true;
      observer.disconnect();
      clearInterval(timer);
      window.removeEventListener("resize", place);
    };
  }, [show, minSize, ...deps]);
  return placement;
}

export const MUSIC_EVENT = "termlab-music";

export type MusicSource =
  | {
      kind: "video";
      video: string;
      list?: string;
      label: string;
      /** For stations: the channel whose current live stream replaces a video that stopped. */
      channel?: string;
    }
  | { kind: "playlist"; list: string; label: string };

const LOFI_GIRL = "UCSJ4gkVC6NrvII8umztf0Ow";

/** Stations that play without a link: 24/7 live streams, checked to play in embeds. */
export const STATIONS: { source: MusicSource; hint: string }[] = [
  { source: { kind: "video", video: "rFZHOHl-L8A", channel: LOFI_GIRL, label: "Lofi Girl" }, hint: "lofi hip hop radio, beats to relax/study to" },
  { source: { kind: "video", video: "7NOSDKb0HlU", channel: "UCOxqgCwgOqC2lMqC5PYz_Dg", label: "Chillhop" }, hint: "Chillhop's lofi hip hop radio" },
  { source: { kind: "video", video: "Dx5qFachd3A", channel: "UCJhjE7wbdYAae1G25m0tHAA", label: "Jazz café" }, hint: "relaxing jazz piano radio" },
  { source: { kind: "video", video: "4xDzrJKXOOY", channel: LOFI_GIRL, label: "Synthwave" }, hint: "synthwave radio, beats to chill/game to" },
  { source: { kind: "video", video: "VAlMDl00mYY", channel: LOFI_GIRL, label: "Sleep" }, hint: "sleep lofi radio, relaxing music to sleep to" },
];

// ---- settings ----

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the choice lasts for this window only.
  }
}

/** Off unless turned on in Settings. */
export function musicEnabled(): boolean {
  return read(ENABLED_KEY) === "on";
}

export function setMusicEnabled(on: boolean) {
  write(ENABLED_KEY, on ? "on" : "off");
  window.dispatchEvent(new Event(MUSIC_EVENT));
}

/** The service's cover (or a station's video) full width above the controls, instead of small beside them. Off unless turned on. */
export function musicBigArt(): boolean {
  return read(BIG_ART_KEY) === "on";
}

export function setMusicBigArt(on: boolean) {
  write(BIG_ART_KEY, on ? "on" : "off");
  window.dispatchEvent(new Event(MUSIC_EVENT));
}

/** YouTube Music unless Spotify was chosen in Settings. */
export function musicService(): MusicService {
  return read(SERVICE_KEY) === "spotify" ? "spotify" : "ytm";
}

export function setMusicService(service: MusicService) {
  write(SERVICE_KEY, service);
  window.dispatchEvent(new Event(MUSIC_EVENT));
}

function savedSource(): MusicSource | null {
  try {
    const s = JSON.parse(read(SOURCE_KEY) ?? "null") as MusicSource | null;
    return s && typeof s === "object" && "kind" in s ? s : null;
  } catch {
    return null;
  }
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function embedUrl(source: MusicSource): string {
  const params = new URLSearchParams({
    enablejsapi: "1",
    autoplay: "1",
    playsinline: "1",
    rel: "0",
    iv_load_policy: "3",
    // The page embedding the player is named by Termlab's native side (`origin`).
  });
  switch (source.kind) {
    case "video":
      if (source.list) params.set("list", source.list);
      return `${YT_ORIGIN}/embed/${source.video}?${params}`;
    case "playlist":
      params.set("list", source.list);
      return `${YT_ORIGIN}/embed/videoseries?${params}`;
  }
}

const ERRORS: Record<number, string> = {
  2: "That link doesn't point to a playable video.",
  5: "This video can't be played here.",
  100: "That video was removed or is private.",
  101: "Its owner doesn't allow playing it outside YouTube.",
  150: "Its owner doesn't allow playing it outside YouTube.",
  153: "YouTube refused to play inside Termlab.",
};

// ---- the card ----

/** YouTube player states, from the player API. */
const PLAYING = 1;
const BUFFERING = 3;

export function MusicCard() {
  const [enabled, setEnabled] = useState(musicEnabled);
  const [bigArt, setBigArt] = useState(musicBigArt);
  const [service, setService] = useState(musicService);
  const serviceRef = useRef(service);
  serviceRef.current = service;
  const serviceName = MUSIC_SERVICES[service].name;
  const [source, setSource] = useState<MusicSource | null>(savedSource);
  const [active, setActive] = useState(false); // the player is loaded (and audible)
  const [open, setOpen] = useState(() => read(OPEN_KEY) === "1");
  const [state, setState] = useState(-1);
  const [now, setNow] = useState<{ title: string; author: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [volume, setVolume] = useState(() => Number(read(VOLUME_KEY) ?? 70));
  /** The volume last set here for the docked service (its own report lags a moment behind). */
  const [dockedVolume, setDockedVolume] = useState<number | null>(null);
  const [volumeOpen, setVolumeOpen] = useState(false);
  /** The computer's output volume; null where it can't be read (then the player's is used). */
  const [macVolume, setMacVolume] = useState<number | null>(null);
  const loadMacVolume = useCallback(() => {
    void api.systemVolume().then(setMacVolume, () => setMacVolume(null));
  }, []);
  // It also changes from the keyboard and the menu bar: re-read when the app or slider is used.
  useEffect(() => {
    loadMacVolume();
    window.addEventListener("focus", loadMacVolume);
    return () => window.removeEventListener("focus", loadMacVolume);
  }, [loadMacVolume]);
  useEffect(() => {
    if (volumeOpen) loadMacVolume();
  }, [volumeOpen, loadMacVolume]);
  // While dragging, at most one change every 70 ms reaches the system, always ending on the last.
  const macVolumeSend = useRef<{ timer?: ReturnType<typeof setTimeout>; next?: number }>({});
  const sendMacVolume = (v: number) => {
    const state = macVolumeSend.current;
    state.next = v;
    if (state.timer) return;
    const flush = () => {
      const value = state.next;
      state.next = undefined;
      state.timer = undefined;
      if (value === undefined) return;
      void api.setSystemVolume(value).catch(() => {});
      state.timer = setTimeout(flush, 70);
    };
    flush();
  };
  const volumeRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!volumeOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!volumeRoot.current?.contains(e.target as Node)) setVolumeOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setVolumeOpen(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [volumeOpen]);
  /** The slot the stations' web view is placed over. */
  const stationSlot = useRef<HTMLDivElement>(null);
  const ready = useRef(false);
  /** A station whose stream stopped is retried once with the channel's current stream. */
  const retried = useRef(false);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  /** What the docked service is playing (null: not open, or nothing played yet). */
  const [docked, setDocked] = useState<DockedMusicState | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  /** When a station last started or resumed: the docked service is being paused for it. */
  const embedStartedAt = useRef(0);
  /** Whether the docked service was playing at the previous check. */
  const dockedWasPlaying = useRef(false);

  // Follow the docked service's view. Only one thing plays at a time, and the newest wins:
  //  - a station was just started: the service is told to pause until it has;
  //  - the service starts while a station plays (you pressed play there): the station stops.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    // Another service was chosen: what the previous one was playing no longer counts.
    setDocked(null);
    setDockedVolume(null);
    dockedWasPlaying.current = false;
    wasSigningIn.current = false;
    // A sign-in page doesn't fit the sidebar's slot (its form starts above what's visible):
    // it's shown enlarged, and the card comes back once signed in.
    const followSignIn = () =>
      api.musicSigningIn(service).then(
        (signingIn) => {
          if (cancelled) return;
          if (signingIn && !wasSigningIn.current) {
            enlargedForSignIn.current = true;
            setBig(true);
          } else if (!signingIn && wasSigningIn.current && enlargedForSignIn.current) {
            enlargedForSignIn.current = false;
            setBig(false);
          }
          wasSigningIn.current = !!signingIn;
        },
        () => {},
      );
    const poll = () =>
      api.musicState(service).then(
        (s) => {
          if (cancelled) return;
          setDocked(s);
          const playing = !!s?.playing;
          if (playing && activeRef.current) {
            const stationIsNewer =
              Date.now() - embedStartedAt.current < STATION_SETTLE_MS || dockedWasPlaying.current;
            if (stationIsNewer) {
              // It hasn't paused yet (the page was busy, or moved on to its next song).
              void api.musicControl(service, "pause").catch(() => {});
            } else {
              setActive(false);
              setState(-1);
              setNow(null);
            }
          }
          // You pressed play in the docked service: that's the player in use now.
          if (playing && !dockedWasPlaying.current && !activeRef.current) {
            setTabState("service");
          }
          dockedWasPlaying.current = playing;
        },
        () => {},
      );
    const check = () => {
      void followSignIn();
      return poll();
    };
    void check();
    const timer = setInterval(check, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [enabled, service]);

  const dockedControl = (action: "playPause" | "next" | "previous") => {
    if (action === "playPause") setDocked((s) => s && { ...s, playing: !s.playing });
    void api.musicControl(service, action).catch(() => {});
  };
  /** Pauses the docked service: a station is taking over. */
  const pauseDocked = () => {
    embedStartedAt.current = Date.now();
    void api.musicControl(serviceRef.current, "pause").catch(() => {});
  };

  // Which player the card is on: the docked service or the stations. It is the tab that's open,
  // and it follows what was last played, so the collapsed bar and the expanded card agree.
  // Stations is where the card starts every time the app opens.
  const [tab, setTabState] = useState<MusicTab>("stations");
  const setTab = (t: MusicTab) => {
    setTabState(t);
  };
  /** The docked service enlarged over the app (for signing in or browsing). */
  const [big, setBig] = useState(false);
  /** Whether the docked page was a sign-in page at the previous check. */
  const wasSigningIn = useRef(false);
  /** The enlarged view was opened for a sign-in page (not by you), so it closes after it. */
  const enlargedForSignIn = useRef(false);
  const [covered, setCovered] = useState(false);
  const dock = useRef<HTMLDivElement>(null);
  const bigDock = useRef<HTMLDivElement>(null);
  const showDocked = enabled && (big || (open && tab === "service"));
  const placement = useNativePlacement(
    showDocked,
    big ? bigDock : dock,
    40,
    (r) =>
      r
        ? api.musicDock(
            service,
            { x: r.left, y: r.top, width: r.width, height: r.height },
            big ? Math.min(1, r.width / (MUSIC_SERVICES[service].minWidth ?? r.width)) : DOCK_ZOOM,
          )
        : api.musicHide(service),
    setCovered,
    (e) => setError(typeof e === "string" ? e : `Couldn't open ${serviceName}.`),
    [big, service],
  );
  useEffect(() => () => {
    placement.current = placement.current.catch(() => {}).then(() => api.musicHide(serviceRef.current)).catch(() => {});
  }, []);
  // Only the chosen service stays loaded: the other one's page is closed, which stops its
  // music. In line behind the placements, so a view isn't closed while it's being placed.
  useEffect(() => {
    const other: MusicService = service === "ytm" ? "spotify" : "ytm";
    placement.current = placement.current.catch(() => {}).then(() => api.musicClose(other)).catch(() => {});
    setError(null);
  }, [service]);

  useEffect(() => {
    if (!big) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setBig(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [big]);

  /** Enlarges the service's page over the app, because you asked. */
  const enlarge = () => {
    enlargedForSignIn.current = false;
    setBig(true);
  };
  const showService = () => {
    setTab("service");
    if (!open) toggleOpen();
  };

  useEffect(() => {
    const on = () => {
      setEnabled(musicEnabled());
      setBigArt(musicBigArt());
      setService(musicService());
    };
    window.addEventListener(MUSIC_EVENT, on);
    return () => window.removeEventListener(MUSIC_EVENT, on);
  }, []);

  const post = useCallback((msg: object) => {
    void api.stationPost(JSON.stringify(msg)).catch(() => {});
  }, []);
  const command = useCallback(
    (func: string, args: unknown[] = []) => post({ event: "command", func, args, id: 1, channel: "widget" }),
    [post],
  );

  // The station playing, as a player address; null when stopped.
  const playerSrc = active && source ? embedUrl(source) : null;
  useEffect(() => {
    if (!playerSrc) return;
    ready.current = false;
    void api.stationOpen(playerSrc).catch((e) => setError(typeof e === "string" ? e : "Couldn't open the player."));
  }, [playerSrc]);
  useEffect(() => {
    if (!active) void api.stationStop().catch(() => {});
  }, [active]);
  useEffect(() => () => void api.stationStop().catch(() => {}), []);
  // Over the card's player slot; out of view (still playing) while the docked service is enlarged
  // over the app or something of Termlab's covers the slot.
  useNativePlacement(
    enabled && !!playerSrc && !big,
    stationSlot,
    16,
    (r) => api.stationPlace(r && { x: r.left, y: r.top, width: r.width, height: r.height }),
    () => {},
    () => {},
    [open],
  );

  // Player → card: state, the current song and errors.
  const onPlayerMessage = useRef<(raw: string) => void>(() => {});
  onPlayerMessage.current = (raw: string) => {
    let data: { event?: string; info?: unknown };
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!data || typeof data !== "object") return;
    if (data.event === "onReady" || data.event === "initialDelivery") {
      if (!ready.current) {
        ready.current = true;
        command("setVolume", [volume]);
      }
    }
    if (data.event === "onError") {
      const s = sourceRef.current;
      if (s?.kind === "video" && s.channel && !retried.current) {
        retried.current = true;
        setError("This stream ended; finding the channel's current one…");
        void api.youtubeLiveVideo(s.channel).then(
          (video) => {
            if (video && video !== s.video) replaceSource({ ...s, video });
            else setError("This station isn't streaming right now.");
          },
          () => setError("This station isn't streaming right now."),
        );
        return;
      }
      setError(ERRORS[Number(data.info)] ?? "YouTube couldn't play this.");
      return;
    }
    if (data.event === "onStateChange" && typeof data.info === "number") setState(data.info);
    const info = data.info as
      | { playerState?: number; videoData?: { title?: string; author?: string } }
      | undefined;
    if (info && typeof info === "object") {
      if (typeof info.playerState === "number") {
        setState(info.playerState);
        if (info.playerState === PLAYING) setError(null);
      }
      const title = info.videoData?.title;
      if (title) setNow({ title, author: info.videoData?.author ?? "" });
    }
  };
  // The player's page queues its messages; they're collected while a station is on.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      api.stationEvents().then(
        (messages) => {
          busy = false;
          if (!cancelled) for (const m of messages) onPlayerMessage.current(m);
        },
        () => {
          busy = false;
        },
      );
    }, 250);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [active]);

  // A station's replacement stream: remembered, so it plays straight away next time.
  function replaceSource(next: MusicSource) {
    setSource(next);
    write(SOURCE_KEY, JSON.stringify(next));
    write(`${STATION_KEY}.${next.label}`, next.kind === "video" ? next.video : "");
    setError(null);
  }

  function play(next: MusicSource) {
    retried.current = false;
    // A station plays the stream that last worked for it.
    const known = next.kind === "video" && next.channel ? read(`${STATION_KEY}.${next.label}`) : null;
    if (known && next.kind === "video" && VIDEO_ID.test(known)) next = { ...next, video: known };
    setSource(next);
    write(SOURCE_KEY, JSON.stringify(next));
    setNow(null);
    setError(null);
    setState(-1);
    pauseDocked();
    setActive(true);
    setTab("stations");
  }

  function toggleOpen() {
    setOpen((o) => {
      write(OPEN_KEY, o ? "0" : "1");
      return !o;
    });
  }

  function playPause() {
    if (!active && docked) return dockedControl("playPause");
    // Nothing to resume on this player (the service not loaded yet, or no station picked):
    // open the card to choose.
    if (!active && (tab === "service" || !source)) {
      if (!open) toggleOpen();
      return;
    }
    if (!active) {
      pauseDocked();
      return setActive(true);
    }
    if (state === PLAYING || state === BUFFERING) return command("pauseVideo");
    // Resuming a paused station also takes over from the docked service.
    pauseDocked();
    command("playVideo");
  }

  function stop() {
    setActive(false);
    setState(-1);
    setNow(null);
  }

  if (!enabled) return null;

  // The docked service drives the card unless a station is playing here.
  const fromDocked = !active && docked !== null;
  // The service's cover, or a station's video, full width above the controls. Not while
  // the service itself is docked in the open card (it shows the cover already), and the
  // open card shows a station's video large anyway.
  const wideCover =
    bigArt &&
    ((fromDocked && !!docked.artwork && !(open && tab === "service")) || (active && !!source && !open));
  const playing = fromDocked ? docked.playing : active && (state === PLAYING || state === BUFFERING);
  const canSkip =
    fromDocked || (active && (source?.kind === "playlist" || (source?.kind === "video" && !!source.list)));
  // Nothing playing: the bar names the player the card will open on.
  const resumable = tab === "stations" && source !== null;
  const title = fromDocked
    ? docked.title
    : active
      ? (now?.title ?? source?.label ?? "")
      : resumable
        ? source.label
        : tab === "service"
          ? serviceName
          : "Stations";
  const subtitle = fromDocked
    ? docked.artist || serviceName
    : active
      ? (now?.author ?? "Loading…")
      : resumable
        ? "Press play to resume"
        : tab === "service"
          ? "Open to play"
          : "Pick a station";
  // One volume control for whichever is playing: the service's own player, or the station.
  // The slider sets the computer's volume where that can be read (macOS); otherwise the
  // player's own.
  const shownVolume = Math.round(macVolume ?? (fromDocked ? (dockedVolume ?? docked.volume ?? 100) : volume));
  const changeVolume = (v: number) => {
    if (macVolume !== null) {
      setMacVolume(v);
      sendMacVolume(v);
    } else if (fromDocked) {
      setDockedVolume(v);
      void api.musicVolume(service, v).catch(() => {});
    } else {
      setVolume(v);
      write(VOLUME_KEY, String(v));
      command("setVolume", [v]);
    }
  };
  const skip = (dir: "next" | "previous") =>
    fromDocked ? dockedControl(dir) : command(dir === "next" ? "nextVideo" : "previousVideo");

  return (
    <section
      className={`music-card${open ? " open" : ""}${active ? " active" : ""}${fromDocked ? " docked" : ""}${wideCover ? " wide-cover" : ""}`}
      aria-label="Music"
    >
      <div className="music-player">
        {fromDocked ? (
          <button className="music-cover" onClick={showService} aria-label={`Show ${serviceName}`}>
            {docked.artwork ? <img src={docked.artwork} alt="" /> : <Icon name="music" size={16} />}
          </button>
        ) : active && source ? (
          // The player itself is a web view of its own, placed over this slot.
          <div className="music-station" ref={stationSlot} role="img" aria-label={`YouTube player: ${now?.title ?? source.label}`} />
        ) : (
          <button className="music-placeholder" onClick={playPause} aria-label="Open the music player">
            <Icon name="music" size={16} />
          </button>
        )}
      </div>

      <div className="music-bar">
        <div className="music-now">
          <TruncatedText className="music-title" text={title} />
          <span className="music-sub">{error ?? subtitle}</span>
        </div>
        <div className="music-controls">
          {/* The collapsed bar leaves "Previous" out, to keep room for the song's name. */}
          {canSkip && open && (
            <button className="icon-btn small" aria-label="Previous" onClick={() => skip("previous")}>
              <Icon name="prev" />
            </button>
          )}
          <button
            className="icon-btn small"
            aria-label={playing ? "Pause" : "Play"}
            onClick={playPause}
            disabled={!fromDocked && !active && !resumable && open}
          >
            <Icon name={playing ? "pause" : "play"} />
          </button>
          {canSkip && (
            <button className="icon-btn small" aria-label="Next" onClick={() => skip("next")}>
              <Icon name="next" />
            </button>
          )}
          {(fromDocked || active) && (
            <div className="music-vol" ref={volumeRoot}>
              <button
                className="icon-btn small"
                aria-label={macVolume !== null ? "Mac volume" : "Volume"}
                aria-expanded={volumeOpen}
                title={`${macVolume !== null ? "Mac volume" : "Volume"} ${shownVolume}%`}
                onClick={() => setVolumeOpen((o) => !o)}
              >
                <Icon name={shownVolume === 0 ? "volumeOff" : "volume"} />
              </button>
              {volumeOpen && (
                <div className="music-vol-pop" role="group" aria-label={macVolume !== null ? "Mac volume" : "Volume"}>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    aria-label={macVolume !== null ? "Mac volume" : "Volume"}
                    value={shownVolume}
                    onChange={(e) => changeVolume(Number(e.target.value))}
                  />
                  <span className="music-vol-value">{shownVolume}%</span>
                </div>
              )}
            </div>
          )}
          <button
            className="icon-btn small music-expand"
            aria-label={open ? "Collapse the music player" : "Expand the music player"}
            aria-expanded={open}
            onClick={toggleOpen}
          >
            <Icon name="chevron" />
          </button>
        </div>
      </div>

      {open && (
        <div className="music-body">
          <div className="music-tabs">
            <div role="tablist" aria-label="Music source" className="segmented small">
              <button
                role="tab"
                aria-selected={tab === "stations"}
                className={tab === "stations" ? "on" : ""}
                onClick={() => setTab("stations")}
              >
                Stations
              </button>
              <button role="tab" aria-selected={tab === "service"} className={tab === "service" ? "on" : ""} onClick={() => setTab("service")}>
                {MUSIC_SERVICES[service].tab}
              </button>
            </div>
            {tab === "service" && <DockNav service={service} />}
          </div>
          {tab === "service" ? (
            <>
              <div className="music-dock">
                <div className="music-dock-slot" ref={dock}>
                  <span className="muted small">
                    {big ? "Shown enlarged" : covered ? "Player temporarily hidden" : `Loading ${serviceName}…`}
                  </span>
                </div>
              </div>
              <button className="btn small music-browse" onClick={enlarge}>
                <Icon name="expand" size={12} /> Browse {serviceName}
              </button>
            </>
          ) : (
            <>
            {active && (
              <div className="music-volume">
                <label htmlFor="music-vol" className="sr">
                  Volume
                </label>
                <input
                  id="music-vol"
                  type="range"
                  min={0}
                  max={100}
                  value={volume}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setVolume(v);
                    write(VOLUME_KEY, String(v));
                    command("setVolume", [v]);
                  }}
                />
                <button className="btn small" onClick={stop}>
                  Stop
                </button>
              </div>
            )}
            <div className="music-stations" role="group" aria-label="Stations">
              {STATIONS.map(({ source: st, hint }) => {
                const on = active && source?.label === st.label;
                return (
                  <button
                    key={st.label}
                    className={`chip${on ? " on" : ""}`}
                    aria-pressed={on}
                    title={hint}
                    onClick={() => play(st)}
                  >
                    {st.label}
                  </button>
                );
              })}
            </div>
            </>
          )}
        </div>
      )}

      {big &&
        createPortal(
          <div className="music-overlay" onMouseDown={(e) => e.target === e.currentTarget && setBig(false)}>
            <div className={`music-big${MUSIC_SERVICES[service].minWidth ? " wide" : ""}`} role="dialog" aria-label={serviceName} data-music-host>
              <div className="music-big-head">
                <strong>{serviceName}</strong>
                <DockNav service={service} />
                <div className="spacer" />
                <button
                  className="icon-btn small"
                  aria-label="Back to the sidebar"
                  title="Back to the sidebar (the music keeps playing)"
                  onClick={() => setBig(false)}
                >
                  <Icon name="close" />
                </button>
              </div>
              <div className="music-big-slot" ref={bigDock} />
            </div>
          </div>,
          document.body,
        )}
    </section>
  );
}

/** Back, home and reload for the docked service's page (it has no browser bar of its own). */
function DockNav({ service }: { service: MusicService }) {
  const { name } = MUSIC_SERVICES[service];
  const go = (action: "back" | "home" | "reload") => void api.musicNavigate(service, action).catch(() => {});
  return (
    <div className="music-nav" role="group" aria-label={`${name} page`}>
      <button className="icon-btn small music-nav-back" aria-label="Back" title="Back" onClick={() => go("back")}>
        <Icon name="arrow" />
      </button>
      <button
        className="icon-btn small"
        aria-label={`${name} home`}
        title={`${name} home`}
        onClick={() => go("home")}
      >
        <Icon name="music" />
      </button>
      <button className="icon-btn small" aria-label="Reload" title="Reload" onClick={() => go("reload")}>
        <Icon name="refresh" />
      </button>
    </div>
  );
}
