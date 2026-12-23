// Settings: a sidebar of sections (General, Notifications, Remote access, Schedules & webhooks, Appearance, Terminal, Agents,
// Sub-agents, Instructions, Shortcuts, About). Every choice applies at once; there is nothing to save.

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { PERMISSIONS, defaultPermission, setDefaultPermission } from "./agents";
import { api, errorText, type AgentAction, type AgentId, type AgentInfo, type AgentInstall, type PermissionPreset } from "./api";
import { AnimeArtSearch } from "./AnimeArtSearch";
import { AutomationsSection } from "./AutomationsSection";
import { ANIME_SOURCES, animeArtEnabled, animeArtSource, setAnimeArtEnabled, setAnimeArtSource } from "./AnimeCard";
import { BACKGROUND_IMAGE_TYPES, removeBackgroundImage, setBackgroundImage, useHasBackgroundImage } from "./backgroundImage";
import { Dialog } from "./Dialog";
import { InstructionsSection } from "./InstructionsSection";
import { RemoteSection } from "./RemoteSection";
import { SubagentsSection } from "./SubagentsSection";
import {
  MUSIC_SERVICES,
  musicBigArt,
  musicEnabled,
  musicService,
  setMusicBigArt,
  setMusicEnabled,
  setMusicService,
  type MusicService,
} from "./MusicCard";
import {
  DEFAULT_PREFS,
  FONT_SIZE_RANGE,
  IMAGE_VISIBILITY_RANGE,
  LINE_HEIGHTS,
  SCROLL_SPEEDS,
  setPrefs,
  usePrefs,
  type CursorStyle,
  type ImageFit,
} from "./prefs";
import { useStore } from "./store";
import { THEMES, THEME_EVENT, chooseTheme, currentTheme, type ThemeId } from "./themes";
import { Icon, Kbd, Logo, Monogram, shortPath } from "./ui";
import { UpdateSettings, useAppUpdate } from "./updates";
import { SHORTCUTS, comboFromEvent, comboProblem, formatCombo, type Combo, type ShortcutId } from "./keybindings";
import {
  IS_MAC,
  MOD_LABEL,
  isDefaultBinding,
  resetAllBindings,
  resetBinding,
  setBinding,
  setRecordingShortcut,
  useBindings,
} from "./shortcuts";

type SectionId =
  | "general"
  | "notifications"
  | "remote"
  | "automations"
  | "appearance"
  | "terminal"
  | "agents"
  | "subagents"
  | "instructions"
  | "shortcuts"
  | "about";

const SECTIONS: { id: SectionId; label: string; icon: Parameters<typeof Icon>[0]["name"]; desc: string }[] = [
  { id: "general", label: "General", icon: "sliders", desc: "How new sessions start, and the background service." },
  { id: "notifications", label: "Notifications", icon: "bell", desc: "When Termlab gets your attention." },
  { id: "remote", label: "Remote access", icon: "globe", desc: "Watch and answer these sessions from a browser or your phone." },
  {
    id: "automations",
    label: "Schedules & webhooks",
    icon: "clock",
    desc: "Start sessions here at set times, or when GitHub, CI or another service calls a URL. Kept on your Termlab server.",
  },
  { id: "appearance", label: "Appearance", icon: "palette", desc: "Colours for the app and its terminals, and the header and sidebar extras." },
  { id: "terminal", label: "Terminal", icon: "terminal", desc: "Text, cursor, scrolling and background in every session's terminal." },
  { id: "agents", label: "Agents", icon: "bot", desc: "The coding agents on this computer, and others you can install." },
  {
    id: "subagents",
    label: "Sub-agents",
    icon: "fork",
    desc: "Let Claude Code, Codex or Gemini start and manage other agents' sessions here, through Termlab's MCP server.",
  },
  {
    id: "instructions",
    label: "Instructions",
    icon: "note",
    desc: "One set of instructions that every agent follows, in every new session.",
  },
  { id: "shortcuts", label: "Shortcuts", icon: "keyboard", desc: "Keyboard shortcuts, and the keys that trigger them." },
  { id: "about", label: "About", icon: "info", desc: "Version and updates." },
];

const MOD = MOD_LABEL;
const SHIFT = IS_MAC ? "⇧" : "Shift+";

/** The section shown when Settings opens again in this window. */
let lastSection: SectionId = "general";

/** Makes Settings open on `id` next time (before `setSettingsOpen(true)`). */
export function settingsOpenAt(id: SectionId) {
  lastSection = id;
}

export function SettingsDialog() {
  const store = useStore();
  const close = () => store.setSettingsOpen(false);
  const [section, setSection] = useState<SectionId>(lastSection);
  const [version, setVersion] = useState<string | null>(null);
  const update = useAppUpdate();
  const tabs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    getVersion().then(setVersion, () => {});
  }, []);

  function go(id: SectionId, focus = false) {
    lastSection = id;
    setSection(id);
    if (focus) tabs.current[id]?.focus();
  }

  function onNavKey(e: KeyboardEvent) {
    const i = SECTIONS.findIndex((s) => s.id === section);
    const to =
      e.key === "ArrowDown" ? (i + 1) % SECTIONS.length
      : e.key === "ArrowUp" ? (i - 1 + SECTIONS.length) % SECTIONS.length
      : e.key === "Home" ? 0
      : e.key === "End" ? SECTIONS.length - 1
      : -1;
    if (to < 0) return;
    e.preventDefault();
    go(SECTIONS[to].id, true);
  }

  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  const installed = store.agents?.filter((a) => a.installed && a.agent !== "shell").length;
  const badge: Partial<Record<SectionId, ReactNode>> = {
    general: !store.daemon.connected ? <span className="settings-tab-dot warn" title="Background service not connected" /> : null,
    agents: store.agents ? <span className="settings-tab-count">{installed}</span> : null,
    about: update.check?.version ? <span className="settings-tab-dot" title="Update available" /> : null,
  };

  return (
    <Dialog onClose={close} width={900} className="settings-dialog" labelledBy="st-title">
      <div className="settings-layout">
        <nav className="settings-nav" aria-labelledby="st-title">
          <h1 id="st-title" className="settings-nav-title">
            Settings
          </h1>
          <div role="tablist" aria-orientation="vertical" aria-labelledby="st-title" className="settings-tabs" onKeyDown={onNavKey}>
            {SECTIONS.map((s) => (
              <button
                key={s.id}
                ref={(el) => {
                  tabs.current[s.id] = el;
                }}
                id={`st-tab-${s.id}`}
                role="tab"
                aria-selected={section === s.id}
                aria-controls="st-panel"
                data-autofocus={section === s.id ? true : undefined}
                className={`settings-tab${section === s.id ? " on" : ""}`}
                onClick={() => go(s.id)}
              >
                <Icon name={s.icon} size={16} />
                <span className="settings-tab-label">{s.label}</span>
                {badge[s.id]}
              </button>
            ))}
          </div>
          <div className="settings-nav-foot">
            <span className="mono">Termlab {version ?? ""}</span>
          </div>
        </nav>

        <div className="settings-main">
          <div className="settings-main-head">
            <div className="settings-main-title">
              <h2>{current.label}</h2>
              <p className="muted small">{current.desc}</p>
            </div>
            <button className="icon-btn" aria-label="Close settings" onClick={close}>
              <Icon name="close" size={16} />
            </button>
          </div>
          <div key={section} id="st-panel" role="tabpanel" aria-labelledby={`st-tab-${section}`} className="settings-content">
            {section === "general" && <GeneralSection />}
            {section === "notifications" && <NotificationsSection />}
            {section === "remote" && <RemoteSection Group={Group} Row={Row} />}
            {section === "automations" && <AutomationsSection Group={Group} Row={Row} onLink={() => go("remote")} />}
            {section === "appearance" && <AppearanceSection />}
            {section === "terminal" && <TerminalSection />}
            {section === "agents" && <AgentsSection />}
            {section === "subagents" && <SubagentsSection Group={Group} Row={Row} />}
            {section === "instructions" && <InstructionsSection Group={Group} Row={Row} />}
            {section === "shortcuts" && <ShortcutsSection />}
            {section === "about" && <AboutSection version={version} />}
          </div>
        </div>
      </div>
    </Dialog>
  );
}

// ---- building blocks ----

function Group({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="settings-group">
      <h3 className="section-heading">{title}</h3>
      <div className="settings-card">{children}</div>
      {note && <p className="muted small settings-note">{note}</p>}
    </section>
  );
}

function Row({ title, desc, labelId, children }: { title: ReactNode; desc?: ReactNode; labelId?: string; children?: ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <span className="settings-row-title" id={labelId}>
          {title}
        </span>
        {desc && <span className="muted small">{desc}</span>}
      </div>
      {children && <div className="settings-row-control">{children}</div>}
    </div>
  );
}

function SwitchRow({
  title,
  desc,
  checked,
  onChange,
}: {
  title: string;
  desc?: ReactNode;
  checked: boolean;
  onChange(on: boolean): void;
}) {
  return (
    <label className="settings-row clickable">
      <span className="settings-row-text">
        <span className="settings-row-title">{title}</span>
        {desc && <span className="muted small">{desc}</span>}
      </span>
      <input type="checkbox" role="switch" className="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

function Segmented<T extends string | number>({
  labelledBy,
  value,
  options,
  onChange,
}: {
  labelledBy: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange(v: T): void;
}) {
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="segmented dark">
      {options.map((o) => (
        <button
          key={String(o.value)}
          role="radio"
          aria-checked={value === o.value}
          className={value === o.value ? "on" : ""}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---- sections ----

function GeneralSection() {
  const store = useStore();
  return (
    <>
      <Group title="New sessions" note="Each session can still pick its own level in the New session dialog.">
        <div className="settings-block">
          <DefaultPermissionPicker />
        </div>
      </Group>
      <Group title="Background service">
        <Row
          title={
            <span className="settings-status">
              <span className={`dot${store.daemon.connected ? " ok" : " bad"}`} aria-hidden="true" />
              {store.daemon.connected ? "Connected" : "Not connected"}
            </span>
          }
          desc={
            store.daemon.connected
              ? "Sessions keep running when you close Termlab, and reopen where you left them."
              : (store.daemon.message ?? "Termlab can't reach its background service, so sessions can't start.")
          }
        />
      </Group>
    </>
  );
}

function NotificationsSection() {
  const prefs = usePrefs();
  const badgeName = IS_MAC ? "Dock badge" : "Taskbar badge";
  return (
    <>
      <Group
        title="System notifications"
        note="Sessions started with notifications turned off stay quiet either way."
      >
        <SwitchRow
          title="When a session needs you"
          desc="An approval or a question. Skipped while you're looking at that session."
          checked={prefs.notifyNeedsYou}
          onChange={(on) => setPrefs({ notifyNeedsYou: on })}
        />
        <SwitchRow
          title="When a session finishes or fails"
          desc="Only while Termlab is in the background."
          checked={prefs.notifyFinished}
          onChange={(on) => setPrefs({ notifyFinished: on })}
        />
        <SwitchRow
          title="Switch to the session from a notification"
          desc="Coming back to Termlab after a notification shows the session it was about. Turn off to stay where you were."
          checked={prefs.openNotifiedSession}
          onChange={(on) => setPrefs({ openNotifiedSession: on })}
        />
      </Group>
      <Group title="App icon">
        <SwitchRow
          title={badgeName}
          desc="Show how many sessions are waiting on you."
          checked={prefs.dockBadge}
          onChange={(on) => setPrefs({ dockBadge: on })}
        />
      </Group>
    </>
  );
}

const MUSIC_SERVICE_OPTIONS: readonly { value: MusicService; label: string }[] = [
  { value: "ytm", label: MUSIC_SERVICES.ytm.name },
  { value: "spotify", label: MUSIC_SERVICES.spotify.name },
];

function AppearanceSection() {
  const prefs = usePrefs();
  const [music, setMusic] = useState(musicEnabled);
  const [bigArt, setBigArt] = useState(musicBigArt);
  const [service, setService] = useState(musicService);
  const [anime, setAnime] = useState(animeArtEnabled);
  const [animeSource, setAnimeSource] = useState(animeArtSource);
  return (
    <>
      <Group
        title="Theme"
        note="A theme colours the app and its terminals together. Agents that draw with their own exact colours (Claude Code's default themes do) keep those for that text."
      >
        <div className="settings-block">
          <ThemePicker />
        </div>
      </Group>
      <Group title="Header">
        <SwitchRow
          title="System monitor"
          desc="CPU, memory and GPU use. Click it for charts and what each session accounts for."
          checked={prefs.systemMonitor}
          onChange={(on) => setPrefs({ systemMonitor: on })}
        />
      </Group>
      <Group title="Music">
        <SwitchRow
          title="Music player"
          desc="Lofi and other radio stations, and your own music, at the bottom of the sidebar."
          checked={music}
          onChange={(on) => {
            setMusic(on);
            setMusicEnabled(on);
          }}
        />
        {music && (
          <Row
            title="Music service"
            labelId="st-music-service"
            desc={`${MUSIC_SERVICES[service].name} opens in the player, where you sign in to it once.`}
          >
            <Segmented
              labelledBy="st-music-service"
              value={service}
              options={MUSIC_SERVICE_OPTIONS}
              onChange={(v) => {
                setService(v);
                setMusicService(v);
              }}
            />
          </Row>
        )}
        {music && (
          <SwitchRow
            title="Large cover art"
            desc="The song's cover, or the station's video, full width above the controls."
            checked={bigArt}
            onChange={(on) => {
              setBigArt(on);
              setMusicBigArt(on);
            }}
          />
        )}
      </Group>
      <Group title="Anime art">
        <SwitchRow
          title="Show anime art"
          desc="A random picture in the sidebar's empty space."
          checked={anime}
          onChange={(on) => {
            setAnime(on);
            setAnimeArtEnabled(on);
          }}
        />
        {anime && (
          <Row
            title="Art from"
            labelId="st-anime-source"
            desc={animeSource === "danbooru" ? "Only what Danbooru rates general, its strictest rating" : "Picked by nekos.best"}
          >
            <Segmented
              labelledBy="st-anime-source"
              value={animeSource}
              options={ANIME_SOURCES}
              onChange={(v) => {
                setAnimeSource(v);
                setAnimeArtSource(v);
              }}
            />
          </Row>
        )}
        {anime && animeSource === "danbooru" && (
          <div className="settings-row art-search-row">
            <div className="settings-row-text">
              <span className="settings-row-title" id="st-anime-search">
                Filters
              </span>
              <span className="muted small">
                Characters, series, artists or other tags; pictures have all of them. Type "-" before a tag to leave it out.
                Tab finishes a suggestion.
              </span>
            </div>
            <AnimeArtSearch labelledBy="st-anime-search" />
          </div>
        )}
      </Group>
    </>
  );
}

const CURSOR_STYLES: { value: CursorStyle; label: string }[] = [
  { value: "block", label: "Block" },
  { value: "bar", label: "Bar" },
  { value: "underline", label: "Underline" },
];

const IMAGE_FITS: { value: ImageFit; label: string }[] = [
  { value: "fill", label: "Fill" },
  { value: "fit", label: "Fit" },
  { value: "tile", label: "Tile" },
];

/** The picture behind every terminal; the preview above shows it too. */
function BackgroundImageGroup() {
  const { toast } = useStore();
  const prefs = usePrefs();
  const hasImage = useHasBackgroundImage();
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const choose = () =>
    run(async () => {
      const path = await openFile({
        multiple: false,
        title: "Choose a background image",
        filters: [{ name: "Images", extensions: BACKGROUND_IMAGE_TYPES }],
      });
      if (typeof path === "string") await setBackgroundImage(path);
    });

  return (
    <Group
      title="Background image"
      note="Shown behind every session's terminal. Agents that paint their own background cover it there."
    >
      <Row title="Image" desc="PNG, JPEG, WebP or GIF, up to 30 MB. Termlab keeps its own copy.">
        <button className="btn" disabled={busy} onClick={() => void choose()}>
          {hasImage ? "Change…" : "Choose image…"}
        </button>
        {hasImage && (
          <button className="btn" disabled={busy} onClick={() => void run(removeBackgroundImage)}>
            Remove
          </button>
        )}
      </Row>
      {hasImage && (
        <Row title="Visibility" labelId="st-image-visibility" desc="Lower keeps text easier to read.">
          <div className="settings-slider">
            <input
              type="range"
              aria-labelledby="st-image-visibility"
              aria-valuetext={`${prefs.terminalImageVisibility}%`}
              {...IMAGE_VISIBILITY_RANGE}
              value={prefs.terminalImageVisibility}
              onChange={(e) => setPrefs({ terminalImageVisibility: Number(e.target.value) })}
            />
            <output className="mono">{prefs.terminalImageVisibility}%</output>
          </div>
        </Row>
      )}
      {hasImage && (
        <Row title="Size" labelId="st-image-fit">
          <Segmented
            labelledBy="st-image-fit"
            value={prefs.terminalImageFit}
            options={IMAGE_FITS}
            onChange={(v) => setPrefs({ terminalImageFit: v })}
          />
        </Row>
      )}
    </Group>
  );
}

function TerminalSection() {
  const prefs = usePrefs();
  const size = prefs.terminalFontSize;
  const isDefault =
    prefs.terminalFontSize === DEFAULT_PREFS.terminalFontSize &&
    prefs.terminalLineHeight === DEFAULT_PREFS.terminalLineHeight &&
    prefs.cursorStyle === DEFAULT_PREFS.cursorStyle &&
    prefs.cursorBlink === DEFAULT_PREFS.cursorBlink &&
    prefs.terminalScrollSpeed === DEFAULT_PREFS.terminalScrollSpeed &&
    prefs.terminalImageVisibility === DEFAULT_PREFS.terminalImageVisibility &&
    prefs.terminalImageFit === DEFAULT_PREFS.terminalImageFit;
  return (
    <>
      <TerminalPreview />
      <Group title="Text">
        <Row title="Font size" labelId="st-font" desc="JetBrains Mono">
          <div className="stepper" role="group" aria-labelledby="st-font">
            <button
              className="icon-btn small"
              aria-label="Smaller"
              disabled={size <= FONT_SIZE_RANGE.min}
              onClick={() => setPrefs({ terminalFontSize: size - 1 })}
            >
              <span aria-hidden="true">−</span>
            </button>
            <output className="mono" aria-live="polite">
              {size}px
            </output>
            <button
              className="icon-btn small"
              aria-label="Larger"
              disabled={size >= FONT_SIZE_RANGE.max}
              onClick={() => setPrefs({ terminalFontSize: size + 1 })}
            >
              <Icon name="plus" />
            </button>
          </div>
        </Row>
        <Row title="Line spacing" labelId="st-lh">
          <Segmented
            labelledBy="st-lh"
            value={prefs.terminalLineHeight}
            options={LINE_HEIGHTS}
            onChange={(v) => setPrefs({ terminalLineHeight: v })}
          />
        </Row>
      </Group>
      <Group title="Cursor">
        <Row title="Shape" labelId="st-cursor">
          <Segmented
            labelledBy="st-cursor"
            value={prefs.cursorStyle}
            options={CURSOR_STYLES}
            onChange={(v) => setPrefs({ cursorStyle: v })}
          />
        </Row>
        <SwitchRow title="Blink" checked={prefs.cursorBlink} onChange={(on) => setPrefs({ cursorBlink: on })} />
      </Group>
      <BackgroundImageGroup />
      <Group title="Scrolling" note="Hold ⌥ Option (Alt) while scrolling to go five times faster still.">
        <Row title="Scroll speed" labelId="st-scroll" desc="Mouse wheel and trackpad">
          <Segmented
            labelledBy="st-scroll"
            value={prefs.terminalScrollSpeed}
            options={SCROLL_SPEEDS}
            onChange={(v) => setPrefs({ terminalScrollSpeed: v })}
          />
        </Row>
      </Group>
      <div>
        <button
          className="btn"
          disabled={isDefault}
          onClick={() =>
            setPrefs({
              terminalFontSize: DEFAULT_PREFS.terminalFontSize,
              terminalLineHeight: DEFAULT_PREFS.terminalLineHeight,
              cursorStyle: DEFAULT_PREFS.cursorStyle,
              cursorBlink: DEFAULT_PREFS.cursorBlink,
              terminalScrollSpeed: DEFAULT_PREFS.terminalScrollSpeed,
              terminalImageVisibility: DEFAULT_PREFS.terminalImageVisibility,
              terminalImageFit: DEFAULT_PREFS.terminalImageFit,
            })
          }
        >
          <Icon name="refresh" /> Reset terminal settings
        </button>
      </div>
    </>
  );
}

/** A few lines drawn like a terminal, with the current theme, font size, spacing and cursor. */
function TerminalPreview() {
  const prefs = usePrefs();
  const [theme, setTheme] = useState(currentTheme);
  useEffect(() => {
    const on = () => setTheme(currentTheme());
    window.addEventListener(THEME_EVENT, on);
    return () => window.removeEventListener(THEME_EVENT, on);
  }, []);
  const a = theme.ansi;
  return (
    <div
      className="term-preview mono"
      aria-label="Preview"
      role="img"
      style={{
        background: theme.tokens.terminal,
        color: theme.tokens.text,
        fontSize: prefs.terminalFontSize,
        lineHeight: prefs.terminalLineHeight,
      }}
    >
      <div>
        <span style={{ color: a.green }}>~/code/billing-api</span> <span style={{ color: a.blue }}>main</span>
      </div>
      <div>
        <span style={{ color: a.magenta }}>❯</span> npm test
      </div>
      <div>
        <span style={{ color: a.green }}>✓</span> 42 passed <span style={{ color: a.brightBlack }}>(1.8s)</span>
      </div>
      <div>
        <span style={{ color: a.yellow }}>!</span> 1 skipped · <span style={{ color: a.red }}>0 failed</span>
      </div>
      <div>
        <span style={{ color: a.magenta }}>❯</span>{" "}
        <span
          className={`term-preview-cursor ${prefs.cursorStyle}${prefs.cursorBlink ? " blink" : ""}`}
          style={{ ["--cursor" as string]: theme.tokens.text }}
        >
          {" "}
        </span>
      </div>
    </div>
  );
}

function AgentsSection() {
  const store = useStore();
  const [checking, setChecking] = useState(false);
  const [open, setOpen] = useState<AgentId | null>(null);
  const installs = store.installs;
  const agents = (store.agents ?? []).filter((a) => a.agent !== "shell");
  const installed = agents.filter((a) => a.installed);
  const available = agents.filter((a) => !a.installed && a.install);

  // Newer versions, looked up online at most every few hours (the service remembers).
  useEffect(() => {
    void store.checkAgentUpdates(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <Group
        title="Installed"
        note="Termlab runs each agent's own CLI, with its own login. Only these are offered for new sessions."
      >
        {store.agents === null ? (
          <Row title="Looking…" />
        ) : installed.length === 0 ? (
          <Row title="No agents found" desc="Install one below, or check again after installing it yourself." />
        ) : (
          installed.map((a) => {
            const run = installs[a.agent];
            const busy = run?.state === "running";
            const live = store.sessions.filter((s) => s.agent === a.agent && s.live).length;
            return (
              <div key={a.agent} className="agent-install">
                <div className="settings-row agent-row">
                  <Monogram agent={a.agent} size={30} />
                  <div className="settings-row-text">
                    <span className="settings-row-title">
                      <span className="agent-name">{a.name}</span>
                      <span className="mono muted small agent-version">{a.installed!.version ?? "installed"}</span>
                      {run?.state === "done" && run.action === "install" && <span className="tag small done">Just installed</span>}
                      {run?.state === "done" && run.action === "update" && <span className="tag small done">Updated</span>}
                    </span>
                    <span className="muted small agent-install-command" title={a.installed!.path}>
                      {a.installed!.loginBilling === "subscription" ? (
                        "Signed in with a subscription"
                      ) : a.installed!.loginBilling === "api_key" ? (
                        "Signed in with an API key"
                      ) : (
                        <span className="mono">{shortPath(a.installed!.path)}</span>
                      )}
                    </span>
                  </div>
                  <div className="agent-install-actions">
                    {a.updateAvailable && a.updateCommand && (
                      <button
                        className="btn small primary"
                        disabled={busy}
                        title={a.updateCommand}
                        onClick={() => void store.agentAction(a.agent, "update")}
                      >
                        {busy && run?.action === "update" ? "Updating…" : `Update to ${a.updateAvailable}`}
                      </button>
                    )}
                    <button
                      className={`icon-btn agent-manage-toggle${open === a.agent ? " open" : ""}`}
                      aria-label={`Manage ${a.name}`}
                      aria-expanded={open === a.agent}
                      title="Details, update and uninstall"
                      onClick={() => setOpen(open === a.agent ? null : a.agent)}
                    >
                      <Icon name="chevron" />
                    </button>
                  </div>
                </div>
                {open === a.agent && <ManageAgent agent={a} busy={busy} live={live} />}
                {run && run.action !== "install" && run.state !== "done" && <RunLog run={run} />}
              </div>
            );
          })
        )}
      </Group>
      {available.length > 0 && (
        <Group
          title="Available to install"
          note="Install runs the vendor's own installer in your login shell, as if you typed the command in a terminal."
        >
          {available.map((a) => {
            const run = installs[a.agent];
            const installing = run?.action === "install" ? run : undefined;
            const command = a.install!.command;
            return (
              <div key={a.agent} className="agent-install">
                <div className="settings-row agent-row missing">
                  <Monogram agent={a.agent} size={30} />
                  <div className="settings-row-text">
                    <span className="settings-row-title">{a.name}</span>
                    {command ? (
                      <span className="mono muted small agent-install-command" title={command}>
                        {command}
                      </span>
                    ) : (
                      <span className="muted small">No install command for this platform. See its website.</span>
                    )}
                  </div>
                  <div className="agent-install-actions">
                    <button
                      className="btn small"
                      title={a.install!.url}
                      onClick={() => void api.openExternal(a.install!.url).catch(() => {})}
                    >
                      <Icon name="globe" /> Website
                    </button>
                    {command && (
                      <button
                        className="btn small"
                        title="Copy the command"
                        onClick={() => void navigator.clipboard?.writeText(command).catch(() => {})}
                      >
                        Copy
                      </button>
                    )}
                    {command && (
                      <button
                        className="btn small primary"
                        disabled={run?.state === "running"}
                        onClick={() => void store.agentAction(a.agent, "install")}
                      >
                        {installing?.state === "running" ? "Installing…" : installing?.state === "failed" ? "Try again" : "Install"}
                      </button>
                    )}
                  </div>
                </div>
                {installing && installing.state !== "done" && <RunLog run={installing} />}
              </div>
            );
          })}
        </Group>
      )}
      <div className="agent-check">
        <button
          className="btn"
          disabled={checking}
          onClick={async () => {
            setChecking(true);
            await store.checkAgentUpdates(true);
            setChecking(false);
          }}
        >
          <Icon name="refresh" /> {checking ? "Checking…" : "Check again"}
        </button>
        <span className="muted small">Looks for agents on this computer, and online for newer versions.</span>
      </div>
    </>
  );
}

const ACTION_WORDS: Record<AgentAction, { ing: string; noun: string }> = {
  install: { ing: "Installing", noun: "install" },
  update: { ing: "Updating", noun: "update" },
  uninstall: { ing: "Uninstalling", noun: "uninstall" },
};

/** What a running or failed install, update or uninstall is doing, or said. */
function RunLog({ run }: { run: AgentInstall }) {
  const words = ACTION_WORDS[run.action];
  return (
    <div className={`agent-install-log${run.state === "failed" ? " failed" : ""}`}>
      <span className="small">
        {run.state === "running" ? (
          <>
            {words.ing} for <Elapsed since={run.startedAt} />. It keeps going if you close Settings.
          </>
        ) : (
          `The ${words.noun} didn't finish. What it said:`
        )}
      </span>
      <InstallOutput text={run.output} running={run.state === "running"} />
    </div>
  );
}

/** An installed agent's details, and its update and uninstall with the commands they run. */
function ManageAgent({ agent: a, busy, live }: { agent: AgentInfo; busy: boolean; live: number }) {
  const store = useStore();
  const [confirm, setConfirm] = useState(false);
  const capsText = [a.hooks && "live status", a.canResume && "resume", a.canFork && "fork"].filter(Boolean).join(", ");
  return (
    <div className="agent-manage">
      <dl className="agent-facts small">
        {a.installed!.loginBilling !== "unknown" && (
          <>
            <dt className="muted">Program</dt>
            <dd className="mono">{a.installed!.path}</dd>
          </>
        )}
        <dt className="muted">In Termlab</dt>
        <dd>
          {capsText ? capsText[0].toUpperCase() + capsText.slice(1) : "Runs in a terminal"}
          {!a.verified && (
            <span className="muted" title="Its flags weren't checked against an installed copy">
              {" "}· unverified
            </span>
          )}
        </dd>
      </dl>
      {!a.updateCommand && !a.uninstallCommand && (
        <span className="muted small">
          Termlab can't tell how this copy was installed. Update or remove it the way you installed it.
        </span>
      )}
      {a.updateCommand && (
        <div className="agent-manage-item">
          <div className="agent-manage-text">
            <span className="small">
              {a.updateAvailable ? `Update to ${a.updateAvailable}` : "Update"}
              {!a.updateAvailable && <span className="muted"> · installs the newest version, if there is one</span>}
            </span>
            <code className="agent-command mono small">{a.updateCommand}</code>
          </div>
          <div className="agent-install-actions">
            <button className="btn small" disabled={busy} onClick={() => void store.agentAction(a.agent, "update")}>
              <Icon name="refresh" /> Update
            </button>
          </div>
        </div>
      )}
      {a.uninstallCommand && (
        <div className="agent-manage-item">
          <div className="agent-manage-text">
            <span className="small">
              Uninstall
              <span className="muted">
                {live > 0
                  ? ` · running in ${live} session${live === 1 ? "" : "s"}: stop ${live === 1 ? "it" : "them"} first`
                  : " · its settings and chat history stay"}
              </span>
            </span>
            <code className="agent-command mono small">{a.uninstallCommand}</code>
          </div>
          <div className="agent-install-actions">
            {confirm ? (
              <>
                <button className="btn small" onClick={() => setConfirm(false)}>
                  Cancel
                </button>
                <button
                  className="btn small danger"
                  disabled={busy || live > 0}
                  onClick={() => {
                    setConfirm(false);
                    void store.agentAction(a.agent, "uninstall");
                  }}
                >
                  Uninstall {a.name}
                </button>
              </>
            ) : (
              <button className="btn small" disabled={busy || live > 0} onClick={() => setConfirm(true)}>
                <Icon name="trash" /> Uninstall
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** An installer's output, kept scrolled to the end while it grows. */
function InstallOutput({ text, running }: { text: string; running: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <pre ref={ref} className="agent-install-output mono small">
      {text.trim() ||
        (running ? "Nothing printed yet. Some installers, npm among them, only print when they're done." : "It printed nothing.")}
    </pre>
  );
}

/** Time since `since` (ms), as 0:42, ticking. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const secs = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <span className="mono">
      {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")}
    </span>
  );
}

const FIXED_SHORTCUTS: { group: string; items: { keys: string[]; label: string }[] }[] = [
  {
    group: "Terminal",
    items: [
      { keys: [`${SHIFT}↵`], label: "New line in Claude Code's prompt" },
      { keys: [`${MOD}V`], label: "Paste a screenshot into Codex, Vibe, Antigravity or OpenCode" },
    ],
  },
  {
    group: "Dialogs and search",
    items: [
      { keys: [`${MOD}↵`], label: "Start, send, or open beside the current session" },
      { keys: ["↑", "↓"], label: "Move through search results" },
      { keys: ["Esc"], label: "Close" },
    ],
  },
];

function ShortcutsSection() {
  const bindings = useBindings();
  const [notice, setNotice] = useState<{ id: ShortcutId; text: string; error?: boolean } | null>(null);
  const allDefault = SHORTCUTS.every((s) => isDefaultBinding(s.id, bindings));
  const groups = [...new Set(SHORTCUTS.map((s) => s.group))];
  return (
    <>
      <p className="muted small settings-intro">
        Click a shortcut, then press the new keys. <Kbd>Esc</Kbd> cancels, <Kbd>{IS_MAC ? "⌫" : "Backspace"}</Kbd>{" "}
        turns it off.
      </p>
      {groups.map((g) => (
        <Group key={g} title={g}>
          {SHORTCUTS.filter((s) => s.group === g).map((s) => (
            <div key={s.id} className="settings-row shortcut-row">
              <div className="settings-row-text">
                <span id={`sc-${s.id}`}>{s.label}</span>
                {notice?.id === s.id && (
                  <span className={`small${notice.error ? " error-text" : " muted"}`} role={notice.error ? "alert" : "status"}>
                    {notice.text}
                  </span>
                )}
              </div>
              <div className="shortcut-edit">
                <KeyRecorder
                  labelledBy={`sc-${s.id}`}
                  combo={bindings[s.id]}
                  onRecord={(combo) => {
                    const problem = combo && comboProblem(combo, IS_MAC);
                    if (problem) {
                      setNotice({ id: s.id, text: problem, error: true });
                      return;
                    }
                    const displaced = setBinding(s.id, combo);
                    const lost = SHORTCUTS.find((x) => x.id === displaced);
                    setNotice(lost ? { id: s.id, text: `Taken from “${lost.label}”, which now has no shortcut.` } : null);
                  }}
                  onCancel={() => setNotice((n) => (n?.id === s.id && n.error ? null : n))}
                />
                <button
                  className="icon-btn small"
                  aria-label={`Reset “${s.label}” to ${formatCombo(s.default, IS_MAC)}`}
                  title={`Reset to ${formatCombo(s.default, IS_MAC)}`}
                  style={{ visibility: isDefaultBinding(s.id, bindings) ? "hidden" : undefined }}
                  onClick={() => {
                    const displaced = resetBinding(s.id);
                    const lost = SHORTCUTS.find((x) => x.id === displaced);
                    setNotice(lost ? { id: s.id, text: `Taken from “${lost.label}”, which now has no shortcut.` } : null);
                  }}
                >
                  <Icon name="refresh" />
                </button>
              </div>
            </div>
          ))}
        </Group>
      ))}
      <div>
        <button
          className="btn"
          disabled={allDefault}
          onClick={() => {
            resetAllBindings();
            setNotice(null);
          }}
        >
          <Icon name="refresh" /> Reset all shortcuts
        </button>
      </div>
      {FIXED_SHORTCUTS.map((g) => (
        <Group key={g.group} title={g.group} note={g.group === "Terminal" ? "These belong to the agents and the terminal, so they can't be changed." : undefined}>
          {g.items.map((s) => (
            <div key={s.label} className="settings-row shortcut-row">
              <span>{s.label}</span>
              <span className="shortcut-keys">
                {s.keys.map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </span>
            </div>
          ))}
        </Group>
      ))}
    </>
  );
}

/**
 * A button that shows a shortcut and, once clicked, records the next key press as the new one.
 * Keys are read on the window, not the button: WebKit (the macOS app's web view) doesn't
 * focus a button when it's clicked, so the button itself would never see the press.
 */
function KeyRecorder({
  combo,
  labelledBy,
  onRecord,
  onCancel,
}: {
  combo: Combo | null;
  labelledBy: string;
  onRecord(combo: Combo | null): void;
  onCancel(): void;
}) {
  const [recording, setRecording] = useState(false);
  const [held, setHeld] = useState<string>("");
  const button = useRef<HTMLButtonElement>(null);
  const callbacks = useRef({ onRecord, onCancel });
  callbacks.current = { onRecord, onCancel };

  useEffect(() => {
    if (!recording) return;
    setRecordingShortcut(true);
    const finish = (result?: { combo: Combo | null }) => {
      setRecording(false);
      setHeld("");
      if (result) callbacks.current.onRecord(result.combo);
      else callbacks.current.onCancel();
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      const noMods = !e.metaKey && !e.ctrlKey && !e.altKey;
      // Tab still moves focus (and ends recording).
      if (e.key === "Tab" && noMods) {
        finish();
        return;
      }
      // Nothing else reaches the dialog, the app's shortcuts or the terminal.
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.repeat || e.isComposing) return;
      if (e.key === "Escape" && noMods && !e.shiftKey) return finish();
      if ((e.key === "Backspace" || e.key === "Delete") && noMods && !e.shiftKey) return finish({ combo: null });
      const next = comboFromEvent(e, IS_MAC);
      if (!next) {
        // Only modifiers so far: show them while the key is awaited.
        const mods = { mod: IS_MAC ? e.metaKey : e.ctrlKey, alt: e.altKey, shift: e.shiftKey, key: "" };
        setHeld(formatCombo(mods, IS_MAC).replace(/\+$/, ""));
        return;
      }
      finish({ combo: next });
    };
    const onKeyUp = (e: globalThis.KeyboardEvent) => {
      e.stopPropagation();
      if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) setHeld("");
    };
    // A click anywhere else ends recording; a click on the button itself is its own toggle.
    const onPointerDown = (e: PointerEvent) => {
      if (!button.current?.contains(e.target as Node)) finish();
    };
    const onWindowBlur = () => finish();
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      setRecordingShortcut(false);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [recording]);

  return (
    <button
      ref={button}
      className={`key-recorder${recording ? " recording" : ""}${combo ? "" : " unset"}`}
      aria-labelledby={labelledBy}
      aria-pressed={recording}
      onClick={(e) => {
        e.currentTarget.focus();
        if (recording) {
          setRecording(false);
          setHeld("");
          onCancel();
        } else setRecording(true);
      }}
    >
      {recording ? (
        <span className="key-recorder-prompt" aria-live="polite">
          {held || "Press keys…"}
        </span>
      ) : combo ? (
        <Kbd>{formatCombo(combo, IS_MAC)}</Kbd>
      ) : (
        <span className="muted small">Not set</span>
      )}
    </button>
  );
}

function AboutSection({ version }: { version: string | null }) {
  return (
    <>
      <div className="about-hero">
        <span className="about-logo">
          <Logo />
        </span>
        <div>
          <div className="about-name">Termlab</div>
          <div className="muted small">
            Version <span className="mono">{version ?? "…"}</span>
          </div>
        </div>
      </div>
      <Group title="Updates" note="Termlab also checks on its own shortly after launch and every six hours.">
        <div className="settings-block">
          <UpdateSettings version={version} hideVersion />
        </div>
      </Group>
    </>
  );
}

// ---- pickers ----

const SWATCH_KEYS = ["red", "green", "yellow", "blue", "magenta", "cyan"] as const;

/** One choice for the app and its terminals; each preview shows a sidebar beside a terminal. */
function ThemePicker() {
  const [current, setCurrent] = useState<ThemeId>(currentTheme().id);
  return (
    <div role="radiogroup" aria-label="Theme" className="theme-grid">
      {THEMES.map((t) => (
        <button
          key={t.id}
          role="radio"
          aria-checked={current === t.id}
          className={`theme-option${current === t.id ? " on" : ""}`}
          onClick={() => {
            chooseTheme(t.id);
            setCurrent(t.id);
          }}
        >
          <span
            className="theme-swatch"
            aria-hidden="true"
            style={{ background: t.tokens.bg, borderColor: t.tokens["border-strong"] }}
          >
            <span className="theme-swatch-side" style={{ background: t.tokens.panel }}>
              <span style={{ background: t.tokens.selected }} />
            </span>
            <span className="theme-swatch-term mono" style={{ background: t.tokens.terminal, color: t.tokens.text }}>
              <span>
                <span style={{ color: t.ansi.green }}>❯</span> npm test
              </span>
              <span className="term-swatch-colors">
                {SWATCH_KEYS.map((k) => (
                  <span key={k} style={{ background: t.ansi[k] }} />
                ))}
              </span>
            </span>
          </span>
          <span className="theme-name">{t.name}</span>
          <span className="muted small">{t.description}</span>
        </button>
      ))}
    </div>
  );
}

/** Which permissions the New session dialog starts on. Each session can still choose its own. */
function DefaultPermissionPicker() {
  const [current, setCurrent] = useState<PermissionPreset>(defaultPermission);
  return (
    <>
      <span className="label" id="set-perm">
        Default permissions
      </span>
      <div role="radiogroup" aria-labelledby="set-perm" className="perm-cards">
        {PERMISSIONS.map((p) => (
          <button
            key={p.key}
            role="radio"
            aria-checked={current === p.key}
            className={`perm-card${current === p.key ? " on" : ""}`}
            onClick={() => {
              setDefaultPermission(p.key);
              setCurrent(p.key);
            }}
          >
            <span className="perm-label">{p.label}</span>
            <span className="muted small">{p.desc}</span>
          </button>
        ))}
      </div>
      {current === "full_auto" && (
        <p className="small settings-warning">
          <Icon name="warning" /> New sessions will start without permission prompts: the agent edits files and runs
          commands on its own.
        </p>
      )}
    </>
  );
}
