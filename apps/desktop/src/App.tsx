import { EnvDialog } from "./EnvDialog";
import { SystemChip } from "./SystemChip";
import { UsageChip } from "./UsageChip";
import { useEffect } from "react";
import { formatCost } from "./agents";
import { api } from "./api";
import { BroadcastDialog, HandOffDialog } from "./HandOffDialog";
import { Inspector } from "./Inspector";
import { MissionControl } from "./MissionControl";
import { NewSessionDialog } from "./NewSessionDialog";
import { Palette } from "./Palette";
import { Panes, SessionDragGhost } from "./Panes";
import { neighbour, type Edge } from "./paneLayout";
import { Sidebar } from "./Sidebar";
import { ConfirmDialog, RenameDialog, SubagentDialog } from "./SmallDialogs";
import { LabelsDialog } from "./Labels";
import { SettingsDialog } from "./SettingsDialog";
import { UpdateBanner, startUpdateChecks } from "./updates";
import { usePrefs } from "./prefs";
import { StoreProvider, useStore } from "./store";
import { Icon, Kbd, Logo } from "./ui";
import { shortcutForEvent, type ShortcutId } from "./keybindings";
import { IS_MAC, getBindings, isRecordingShortcut, shortcutLabel, useBindings } from "./shortcuts";

export function App() {
  return (
    <StoreProvider>
      <Shell />
    </StoreProvider>
  );
}

/** Restarts an outdated background service; it asks first when agents are mid-turn. */
function RestartServiceButton() {
  const store = useStore();
  const busy = store.sessions.filter((s) => s.live && s.status === "running");
  const restart = () => void store.run(() => api.restartDaemon());
  return (
    <button
      className="btn small"
      onClick={() =>
        busy.length === 0
          ? restart()
          : store.confirm({
              title: "Restart the background service?",
              body: `${busy.length} session${busy.length === 1 ? " is" : "s are"} working right now (${busy
                .map((s) => s.title)
                .slice(0, 3)
                .join(", ")}${busy.length > 3 ? ", …" : ""}). Every session is reopened with its conversation after the restart, but work in progress, including running sub-agents, stops.`,
              action: "Restart now",
              onConfirm: restart,
            })
      }
    >
      Restart service
    </button>
  );
}

function Shell() {
  const store = useStore();
  const selected = store.visibleSessions.find((s) => s.id === store.selectedId) ?? null;
  useShortcuts();
  useEffect(startUpdateChecks, []);

  return (
    <div className="app">
      <Header />
      <UpdateBanner />
      {store.daemon.message && (
        <div role="status" className="banner daemon">
          <span>{store.daemon.message}</span>
          {store.daemon.outdated && <RestartServiceButton />}
        </div>
      )}
      <div className="workspace">
        <Sidebar />
        {store.view === "mission" ? (
          <main className="main">
            <MissionControl />
          </main>
        ) : (
          <>
            <main className="main">
              {selected ? <Panes /> : <Empty />}
            </main>
            {selected && store.inspectorOpen && <Inspector session={selected} />}
          </>
        )}
      </div>

      {store.newSession && <NewSessionDialog />}
      {store.paletteOpen && <Palette />}
      {store.handOffFor && <HandOffDialog />}
      {store.broadcastFor !== null && <BroadcastDialog />}
      {store.envFolder && <EnvDialog key={store.envFolder.id} folder={store.envFolder} />}
      {store.renameFor && <RenameDialog />}
      {store.labelsFor && <LabelsDialog />}
      {store.subagentView && <SubagentDialog />}
      {store.settingsOpen && <SettingsDialog />}
      {store.confirmRequest && <ConfirmDialog />}
      <Toasts />
      <SessionDragGhost />
    </div>
  );
}

function Header() {
  const store = useStore();
  const bindings = useBindings();
  const { systemMonitor } = usePrefs();
  const running = store.sessions.filter((s) => !s.onHold && s.status === "running").length;
  const needs = store.sessions.filter((s) => !s.onHold && s.status === "needs_you").length;
  const installed = (store.agents ?? []).filter((a) => a.installed && a.agent !== "shell").length;
  const startOfDay = new Date().setHours(0, 0, 0, 0);
  // Spend is shown only for API-key sessions; subscription sessions have no per-session cost.
  const spend = store.sessions
    .filter((s) => s.billing === "api_key" && s.lastActivityAt >= startOfDay)
    .reduce((sum, s) => sum + (s.usage?.costUsd ?? 0), 0);
  const anyApiKey = store.sessions.some((s) => s.billing === "api_key");

  return (
    <header className="app-header">
      <div className="brand">
        <Logo />
        <span>Termlab</span>
      </div>
      <nav aria-label="Views" className="segmented">
        <button className={store.view === "focus" ? "on" : ""} aria-pressed={store.view === "focus"} onClick={() => store.setView("focus")}>
          Focus
        </button>
        <button className={store.view === "mission" ? "on" : ""} aria-pressed={store.view === "mission"} onClick={() => store.setView("mission")}>
          Mission control
        </button>
      </nav>
      <div className="header-chips">
        <span className="hchip">
          <span style={{ color: "var(--running)" }}>●</span> {running} running
        </span>
        {needs > 0 && <span className="hchip amber">▲ {needs} need you</span>}
        <span className="hchip">
          {anyApiKey ? `${formatCost(spend)} today · ` : ""}
          {installed} agent{installed === 1 ? "" : "s"}
        </span>
        <UsageChip />
        {systemMonitor && <SystemChip />}
      </div>
      <div className="spacer" />
      <button className="btn search-btn" onClick={() => store.setPaletteOpen(true)}>
        <Icon name="search" /> <span className="search-label">Search or run a command</span>{" "}
        {shortcutLabel("palette", bindings) && <Kbd>{shortcutLabel("palette", bindings)}</Kbd>}
      </button>
      <button className="btn primary" onClick={() => store.openNewSession()}>
        <Icon name="plus" /> New session
      </button>
      <button className="icon-btn" aria-label="Settings" title="Settings" onClick={() => store.setSettingsOpen(true)}>
        <Icon name="settings" size={16} />
      </button>
    </header>
  );
}

function Empty() {
  const store = useStore();
  const bindings = useBindings();
  if (store.sessionFilter === "on_hold") {
    const hasHeldSessions = store.visibleSessions.length > 0;
    return (
      <div className="empty">
        <Logo />
        <h2>{hasHeldSessions ? "No session selected" : "No sessions on hold"}</h2>
        <p className="muted">
          {hasHeldSessions
            ? "Pick an on-hold session on the left."
            : "Sessions you put on hold will appear here."}
        </p>
      </div>
    );
  }
  return (
    <div className="empty">
      <Logo />
      {store.folders.length === 0 ? (
        <>
          <h2>Add a project folder to get started</h2>
          <p className="muted">Termlab runs your agents' own CLIs in each folder, using their own logins.</p>
        </>
      ) : (
        <>
          <h2>No session selected</h2>
          <p className="muted">Pick one on the left, or start a new one.</p>
        </>
      )}
      <div className="empty-actions">
        <button className="btn primary tall" onClick={() => store.openNewSession()}>
          <Icon name="plus" /> New session <span className="mono kbd-hint">{shortcutLabel("newSession", bindings)}</span>
        </button>
        <button className="btn tall" onClick={() => store.openNewSession({ tab: "resume", everywhere: true })}>
          <Icon name="refresh" /> Load sessions from your agents…
        </button>
      </div>
    </div>
  );
}

function Toasts() {
  const store = useStore();
  return (
    <div className="toasts" role="status" aria-live="polite">
      {store.toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span>{t.text}</span>
          <button className="icon-btn" aria-label="Dismiss" onClick={() => store.dismissToast(t.id)}>
            <Icon name="close" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Shortcuts that act on the panes, so only in the focus view with a session open. */
const PANE_SHORTCUTS = new Set<ShortcutId>(["split", "splitDown", "closePane","paneLeft", "paneRight", "paneUp", "paneDown"]);

function useShortcuts() {
  const store = useStore();
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.repeat || e.isComposing || isRecordingShortcut()) return;
      const id = shortcutForEvent(e, getBindings(), IS_MAC);
      if (!id) return;
      const active = store.selectedId;
      const inPanes = store.view === "focus" && !!active && store.layout !== null;
      if (id === "handOff" && !active) return;
      // Nor behind a dialog, where the panes aren't what you're working in.
      if (PANE_SHORTCUTS.has(id) && (!inPanes || document.querySelector('[role="dialog"]'))) return;
      e.preventDefault();
      // Not to the terminal as well: off macOS these are Ctrl combinations it would act on.
      e.stopPropagation();
      // The session a new pane opens with: one that isn't on screen yet, running ones first.
      const offScreen = () => {
        const rest = store.visibleSessions.filter((s) => !store.paneIds.includes(s.id));
        const next = rest.find((s) => s.live) ?? rest[0];
        if (!next) store.toast("Every session is already on screen.", "info");
        return next;
      };
      const move = (edge: Edge) => {
        const to = store.layout && active ? neighbour(store.layout, active, edge) : null;
        if (to) store.focusPane(to);
      };
      switch (id) {
        case "palette":
          store.setPaletteOpen(!store.paletteOpen);
          break;
        case "newSession":
          store.openNewSession();
          break;
        case "settings":
          store.setSettingsOpen(!store.settingsOpen);
          break;
        case "focusView":
          store.setView("focus");
          break;
        case "missionView":
          store.setView("mission");
          break;
        case "inspector":
          store.toggleInspector();
          break;
        case "handOff":
          store.setHandOffFor(store.selectedId);
          break;
        case "split":
        case "splitDown": {
          const next = offScreen();
          if (next) store.openInSplit(next.id, id === "split" ? "right" : "bottom");
          break;
        }
        case "closePane":
          if (active && store.paneIds.length > 1) store.closePane(active);
          break;
        case "paneLeft":
          move("left");
          break;
        case "paneRight":
          move("right");
          break;
        case "paneUp":
          move("top");
          break;
        case "paneDown":
          move("bottom");
          break;
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [store]);
}
