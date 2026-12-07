// Right-click menu items for sessions and folders, shared by the sidebar and mission control.

import { api, errorText, type Folder, type Session } from "./api";
import { AGENTS } from "./agents";
import type { MenuItem } from "./ContextMenu";
import type { useStore } from "./store";
import { shortcutLabel } from "./shortcuts";
import { IS_MAC } from "./shortcuts";
import { MAX_PANES } from "./paneLayout";
import { bulkOutcome, countSessions } from "./sessionSelection";

type Store = ReturnType<typeof useStore>;

/** `onPick`: where sessions can be ticked for a bulk action (the sidebar), ticks this one. */
export function sessionMenu(store: Store, s: Session, opts?: { onPick(): void; picking: boolean }): MenuItem[] {
  const info = store.agents?.find((a) => a.agent === s.agent);
  const name = AGENTS[s.agent].name;
  // A terminal reopens as a fresh shell.
  const canResume = !s.live && (s.agent === "shell" || (!!s.agentSessionId && !!info?.canResume));
  const canFork = !!s.agentSessionId && !!info?.canFork;
  const onScreen = store.paneIds.includes(s.id);
  const full = !onScreen && store.paneIds.length >= MAX_PANES;
  const noSplit = !store.selectedId
    ? "Open a session first"
    : onScreen
      ? store.paneIds.length > 1 ? "Already on screen: drag its header to move it" : "This is the session already open"
      : full ? `${MAX_PANES} panes are open: close one first` : undefined;
  const items: MenuItem[] = [
    { label: "Open", onSelect: () => store.select(s.id, { view: "focus", tab: "terminal" }) },
    {
      label: "Open on the right",
      disabled: !!noSplit,
      hint: noSplit ?? "Or drag it onto the terminal",
      onSelect: () => store.openInSplit(s.id, "right"),
    },
    { label: "Open below", disabled: !!noSplit, onSelect: () => store.openInSplit(s.id, "bottom") },
  ];
  if (onScreen && store.paneIds.length > 1) {
    items.push({
      label: "Close pane",
      shortcut: (store.selectedId === s.id && shortcutLabel("closePane")) || undefined,
      onSelect: () => store.closePane(s.id),
    });
  }
  items.push(
    { label: "Rename…", onSelect: () => store.setRenameFor(s.id) },
    { label: "Labels…", onSelect: () => store.setLabelsFor(s.id) },
    {
      label: s.onHold ? "Take off hold" : "Put on hold",
      hint: s.onHold ? "Show in active session tabs again" : "Move to On hold; the process keeps running",
      onSelect: () => void store.setOnHold(s.id, !s.onHold),
    },
  );
  if (opts) {
    items.push({
      label: opts.picking ? "Add to selection" : "Select",
      hint: `To stop or remove several at once. Or ${IS_MAC ? "⌘" : "Ctrl"}-click it; Shift-click selects a range`,
      onSelect: opts.onPick,
    });
  }
  items.push("separator");
  if (!s.live) {
    items.push({
      label: s.agent === "shell" ? "Reopen terminal" : "Resume here",
      disabled: !canResume || store.restarting.has(s.id),
      hint: canResume ? undefined : `${name}'s session id isn't known, or ${name} can't resume`,
      onSelect: () =>
        void store.run(async () => {
          const r = await api.restart(s.id);
          store.show(r);
        }),
    });
  }
  items.push(
    {
      label: "Fork session",
      disabled: !canFork,
      hint: canFork ? undefined : `${name} can't fork this session`,
      onSelect: () =>
        void store.run(async () => {
          const f = await api.fork(s.id);
          store.show(f);
        }),
    },
    { label: "Hand off to…", shortcut: shortcutLabel("handOff") || undefined, onSelect: () => store.setHandOffFor(s.id) },
    {
      label: "Open in terminal",
      disabled: s.live || !s.agentSessionId,
      hint: s.live ? "Stop it here first: two terminals on one conversation would collide" : undefined,
      onSelect: () =>
        void store.run(async () => {
          const d = await api.details(s.id);
          if (!d.resumeCommand) throw `${name}'s session id isn't known`;
          await api.openInTerminal(d.cwd, d.resumeCommand);
        }),
    },
    "separator",
  );
  if (s.live) {
    const restarting = store.restarting.has(s.id);
    const canRestart = !!s.agentSessionId && !!info?.canResume;
    items.push({
      label: restarting ? "Restarting…" : s.updateReady ? "Restart to update" : "Restart session",
      disabled: restarting || !canRestart,
      hint: !canRestart
        ? "The conversation must be resumable before restarting"
        : s.origin === "attached"
          ? `${name} restarts its background session on this conversation; interrupts any work in progress`
          : "Stops the current process and resumes this conversation; interrupts any work in progress",
      onSelect: () => void store.restartSession(s.id),
    });
    if (!s.updateReady && s.updateAvailable)
      items.push({
        label: restarting ? "Updating…" : `Update ${name} to ${s.updateAvailable}`,
        disabled: restarting || !canRestart,
        hint: `Installs ${name} ${s.updateAvailable} into the copy this session runs, then restarts it on this conversation`,
        onSelect: () => void store.restartSession(s.id, true),
      });
    items.push({ label: "Stop session", danger: true, disabled: store.restarting.has(s.id), onSelect: () => void store.run(() => api.stop(s.id)) });
  }
  items.push({
    label: s.live ? "Stop and remove from Termlab" : "Remove from Termlab",
    danger: true,
    disabled: store.restarting.has(s.id),
    hint: `Removes it from Termlab; ${name}'s own history is kept`,
    onSelect: () => void store.run(() => api.deleteSession(s.id)),
  });
  return items;
}

/** Runs a bulk action on each session and says in one toast how it went. */
async function bulk(store: Store, done: string, list: Session[], act: (s: Session) => Promise<unknown>) {
  const results = await Promise.allSettled(list.map(act));
  const failed = results.filter((r) => r.status === "rejected");
  const first = failed[0] ? errorText(failed[0].reason) : undefined;
  store.toast(bulkOutcome(done, list.length, failed.length, first), failed.length ? "error" : "info");
}

/** A session that is being restarted is left alone, as in its own menu. */
function actionable(store: Store, list: Session[]): Session[] {
  return list.filter((s) => !store.restarting.has(s.id));
}

/** Stops the running ones among `list`; asks first when some of them are mid-turn. */
export function stopSessions(store: Store, list: Session[]) {
  const live = actionable(store, list).filter((s) => s.live);
  if (live.length === 0) return;
  const stop = () => void bulk(store, "Stopped", live, (s) => api.stop(s.id));
  const busy = live.filter((s) => s.status === "running").length;
  if (busy === 0) return stop();
  store.confirm({
    title: `Stop ${countSessions(live.length)}?`,
    body: `${busy === live.length ? (busy === 1 ? "It is" : "They are") : `${busy} of them ${busy === 1 ? "is" : "are"}`} working right now, and work in progress stops. The conversations stay in Termlab and can be resumed.`,
    action: live.length === 1 ? "Stop session" : "Stop sessions",
    onConfirm: stop,
  });
}

/** Removes `list` from Termlab after asking, stopping the ones that still run. */
export function removeSessions(store: Store, list: Session[], onDone?: () => void) {
  const targets = actionable(store, list);
  if (targets.length === 0) return;
  const live = targets.filter((s) => s.live).length;
  const one = targets.length === 1;
  const running =
    live === 0 ? "" : ` ${live === targets.length ? (one ? "It is" : "They are") : `${live} of them ${live === 1 ? "is" : "are"}`} still running and will be stopped.`;
  store.confirm({
    title: live > 0 ? `Stop and remove ${countSessions(targets.length)}?` : `Remove ${countSessions(targets.length)} from Termlab?`,
    body: `This removes ${one ? "it" : "them"} from Termlab, including the saved terminal output.${running} The agents' own histories are kept.`,
    action: live > 0 ? "Stop and remove" : "Remove",
    onConfirm: () => void bulk(store, "Removed", targets, (s) => api.deleteSession(s.id)).then(onDone),
  });
}

/** Right-click menu for the ticked sessions. */
export function selectionMenu(store: Store, list: Session[], clear: () => void): MenuItem[] {
  const targets = actionable(store, list);
  const live = targets.filter((s) => s.live).length;
  return [
    {
      label: live > 0 ? `Stop ${countSessions(live)}` : "Stop sessions",
      danger: true,
      disabled: live === 0,
      hint: live === 0 ? "None of them are running" : live < list.length ? "The ones that are running" : undefined,
      onSelect: () => stopSessions(store, list),
    },
    {
      label: `${live > 0 ? "Stop and remove" : "Remove"} ${countSessions(targets.length)} from Termlab…`,
      danger: true,
      disabled: targets.length === 0,
      hint: "Removes them from Termlab; the agents' own histories are kept",
      onSelect: () => removeSessions(store, list, clear),
    },
    "separator",
    { label: "Clear selection", shortcut: "Esc", onSelect: clear },
  ];
}

/** `onPickAll`: ticks the folder's sessions as listed (see `sessionMenu`). */
export function folderMenu(store: Store, f: Folder, opts?: { onPickAll(): void; listed: number }): MenuItem[] {
  const inFolder = store.sessions.filter((s) => s.folderId === f.id);
  const live = inFolder.filter((s) => s.live);
  const pickAll: MenuItem[] = opts
    ? [
        {
          label: "Select all sessions",
          disabled: opts.listed === 0,
          hint: opts.listed === 0 ? "No sessions are listed here" : "To stop or remove them at once",
          onSelect: opts.onPickAll,
        },
      ]
    : [];
  return [
    { label: "New session here", onSelect: () => store.openNewSession({ folderId: f.id }) },
    { label: "Edit .env…", onSelect: () => store.setEnvFolder(f) },
    { label: "Sessions in this folder…", onSelect: () => store.openNewSession({ tab: "resume", folderId: f.id }) },
    {
      label: "Broadcast to running sessions…",
      disabled: live.length === 0,
      hint: live.length === 0 ? "No sessions are running here" : undefined,
      onSelect: () => store.setBroadcastFor(f.id),
    },
    {
      label: "Stop idle sessions",
      disabled: !live.some((s) => s.status === "idle"),
      onSelect: () =>
        void store.run(async () => {
          const n = await api.stopIdle(f.id);
          store.toast(`Stopped ${n} idle session${n === 1 ? "" : "s"} in ${f.name}`, "info");
        }),
    },
    ...pickAll,
    "separator",
    {
      label: "Remove folder",
      danger: true,
      disabled: live.length > 0,
      hint: live.length > 0 ? "Stop its running sessions first" : undefined,
      onSelect: () =>
        store.confirm({
          title: `Remove ${f.name}?`,
          body: `This removes the folder and its ${inFolder.length} session${inFolder.length === 1 ? "" : "s"} from Termlab, including their saved terminal output. The folder itself and the agents' own histories are not touched.`,
          action: "Remove folder",
          onConfirm: () => void store.run(() => api.removeFolder(f.id)),
        }),
    },
  ];
}
