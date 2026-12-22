import { useProjectOrder } from "./useProjectOrder";
import { useEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent as ReactMouseEvent } from "react";
import { TruncatedText } from "./TruncatedText";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errorText, type Folder, type Session, type SubAgent } from "./api";
import { AGENTS, needsAttention, relativeTime, sessionColor, tildify } from "./agents";
import { AnimeCard } from "./AnimeCard";
import { MusicCard } from "./MusicCard";
import { useContextMenu } from "./ContextMenu";
import { folderMenu, removeSessions, selectionMenu, sessionMenu, stopSessions } from "./sessionMenu";
import { countSessions, pickRange, prunePicks, togglePick } from "./sessionSelection";
import { useStore } from "./store";
import { matchesSessionFilter, type SessionFilter } from "./sessionFilters";
import { Dot, Icon, Monogram, StatusText } from "./ui";
import { IS_MAC, shortcutHint } from "./shortcuts";
import { beginSessionDrag } from "./sessionDrag";
import { LabelChip, SessionLabels } from "./Labels";

/** Folder groups show this many sessions until expanded. */
const GROUP_PREVIEW = 8;
const COLLAPSED_KEY = "termlab.sidebar.collapsed";
const NO_PICKS: ReadonlySet<string> = new Set();

/** Collapsed folders are a per-viewer convenience, kept in localStorage. */
function loadCollapsed(): Set<number> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as number[]);
  } catch {
    return new Set();
  }
}

function saveCollapsed(ids: Set<number>) {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...ids]));
  } catch {
    // Storage unavailable: collapsing still works for this window.
  }
}

export function Sidebar() {
  const store = useStore();
  const { folders, sessions } = store;
  const order = useProjectOrder(folders, store.moveFolder);
  const menu = useContextMenu();
  const [query, setQuery] = useState("");
  const { sessionFilter: filter, setSessionFilter: setFilter } = store;
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<number>>(loadCollapsed);
  const { labels, labelsOf } = store;
  const [pickedLabel, setLabelFilter] = useState<number | null>(null);
  // A label that has since been deleted filters nothing.
  const labelFilter = labels.some((l) => l.id === pickedLabel) ? pickedLabel : null;

  const counts: Record<SessionFilter, number> = {
    all: sessions.filter((s) => matchesSessionFilter(s, "all")).length,
    attention: sessions.filter((s) => matchesSessionFilter(s, "attention")).length,
    running: sessions.filter((s) => matchesSessionFilter(s, "running")).length,
    on_hold: sessions.filter((s) => matchesSessionFilter(s, "on_hold")).length,
  };

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (s: Session) =>
      matchesSessionFilter(s, filter) &&
      (labelFilter === null || labelsOf(s.id).some((l) => l.id === labelFilter)) &&
      (!q ||
        s.title.toLowerCase().includes(q) ||
        AGENTS[s.agent].name.toLowerCase().includes(q) ||
        (s.model ?? "").toLowerCase().includes(q) ||
        labelsOf(s.id).some((l) => l.name.toLowerCase().includes(q)));
    return folders.map((f) => ({
      folder: f,
      sessions: sessions.filter((s) => s.folderId === f.id && match(s)),
    }));
  }, [folders, sessions, query, filter, labelFilter, labelsOf]);

  const filtering = filter !== "all" || query.trim() !== "" || labelFilter !== null;

  // The sessions as listed, top to bottom (respecting the filter, collapsed folders and
  // "Show more"), for PgUp / PgDn.
  const ordered = useMemo(
    () =>
      groups.flatMap(({ folder, sessions: list }) => {
        if (collapsed.has(folder.id) && !filtering) return [];
        return expanded.has(folder.id) || filtering ? list : list.slice(0, GROUP_PREVIEW);
      }),
    [groups, collapsed, expanded, filtering],
  );
  const orderedRef = useRef(ordered);
  orderedRef.current = ordered;

  // Sessions ticked for a bulk action: Cmd/Ctrl+click, Shift+click for a range, or "Select"
  // in a row's menu. A plain click opens that session and ends the selection, as in a file
  // manager.
  const [picks, setPicks] = useState(NO_PICKS);
  const pickAnchor = useRef<string | null>(null);
  const listedIds = useMemo(() => ordered.map((s) => s.id), [ordered]);
  // Only what is listed counts, so an action never reaches a session that isn't ticked on screen.
  const picked = useMemo(() => prunePicks(picks, listedIds), [picks, listedIds]);
  useEffect(() => {
    if (picked !== picks) setPicks(picked);
  }, [picked, picks]);
  const pickedSessions = useMemo(() => ordered.filter((s) => picked.has(s.id)), [ordered, picked]);
  const picking = picked.size > 0;
  const pickedLive = pickedSessions.filter((s) => s.live && !store.restarting.has(s.id)).length;

  function clearPicks() {
    pickAnchor.current = null;
    setPicks(NO_PICKS);
  }

  function pick(id: string) {
    pickAnchor.current = id;
    setPicks(togglePick(picked, id));
  }

  /** True when the click ticked sessions rather than opening one. */
  function pickClick(e: ReactMouseEvent, id: string): boolean {
    // The highlighted row already reads as selected, so a selection starts from it.
    const open = store.view === "focus" && store.selectedId && listedIds.includes(store.selectedId) ? store.selectedId : null;
    if (e.shiftKey) {
      setPicks(new Set([...picked, ...pickRange(listedIds, pickAnchor.current ?? open, id)]));
      pickAnchor.current ??= id;
      return true;
    }
    if (IS_MAC ? e.metaKey : e.ctrlKey) {
      pickAnchor.current = id;
      setPicks(togglePick(!picking && open && open !== id ? new Set([open]) : picked, id));
      return true;
    }
    if (picking) clearPicks();
    return false;
  }

  // Esc ends the selection, from wherever the focus is: it must not reach the agent in the
  // terminal instead. Dialogs, menus and a drag in progress take their own Esc.
  useEffect(() => {
    if (!picking) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      if (document.body.classList.contains("session-dragging")) return;
      e.preventDefault();
      e.stopPropagation();
      pickAnchor.current = null;
      setPicks(NO_PICKS);
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picking]);

  // PgUp / PgDn move to the previous / next session. Shift+PgUp/PgDn still scroll the
  // terminal's history. Not while a dialog or the palette is open.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "PageUp" && e.key !== "PageDown") return;
      if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      // In a text box (the project notes) they move the caret; xterm's own input box excepted.
      const t = e.target;
      if (t instanceof HTMLTextAreaElement && !t.classList.contains("xterm-helper-textarea")) return;
      const list = orderedRef.current;
      if (list.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const i = list.findIndex((x) => x.id === store.selectedId);
      const next =
        i === -1 ? 0 : e.key === "PageDown" ? Math.min(i + 1, list.length - 1) : Math.max(i - 1, 0);
      store.select(list[next].id, { view: "focus" });
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [store]);

  async function addFolder() {
    const path = await open({ directory: true, multiple: false, title: "Add project folder" });
    if (typeof path === "string") await store.addFolder(path);
  }

  function toggle(set: Set<number>, id: number): Set<number> {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }

  return (
    <nav className="sidebar" aria-label="Sessions">
      <div className="sidebar-top">
        <label htmlFor="sb-search" className="sr">
          Filter sessions
        </label>
        <div className="search-field">
          <Icon name="search" />
          <input
            id="sb-search"
            placeholder="Filter sessions"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div role="group" aria-label="Show" className="filter-tabs">
          {(
            [
              ["all", "All"],
              ["attention", "Attention"],
              ["running", "Running"],
              ["on_hold", "On hold"],
            ] as [SessionFilter, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              aria-label={`${label}, ${counts[key]} sessions`}
              aria-pressed={filter === key}
              className={filter === key ? "on" : ""}
              onClick={() => setFilter(key)}
              title={key === "attention" ? "Needs you, or ended with an error" : undefined}
            >
              <span className="filter-label">{label}</span>
              {counts[key] > 0 && <span aria-hidden="true" className={`filter-count${key === "attention" ? " hot" : ""}`}>
                {counts[key]}
              </span>}
            </button>
          ))}
        </div>
        {labels.length > 0 && (
          <div role="group" aria-label="Show sessions labelled" className="label-filter">
            {labels.map((l) => (
              <button
                key={l.id}
                aria-pressed={labelFilter === l.id}
                className={labelFilter === l.id ? "on" : labelFilter !== null ? "off" : ""}
                title={labelFilter === l.id ? "Show all sessions" : `Show only sessions labelled ${l.name}`}
                onClick={() => setLabelFilter(labelFilter === l.id ? null : l.id)}
              >
                <LabelChip label={l} />
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="sidebar-list" ref={order.list}>
        <span className="sr" role="status">{order.announcement}</span>
        <div className="list-head">
          <span className="section-heading">Projects</span>
          <div className="spacer" />
          <button
            className="icon-btn small"
            aria-label="Load existing sessions"
            title="Load existing sessions…"
            onClick={() => store.openNewSession({ tab: "resume", everywhere: true })}
          >
            <Icon name="refresh" />
          </button>
          <button
            className="icon-btn small"
            aria-label="Add project folder"
            title="Add project folder…"
            onClick={() => void addFolder()}
          >
            <Icon name="folderPlus" />
          </button>
          <button
            className="icon-btn small"
            aria-label="New session"
            title={`New session${shortcutHint("newSession")}`}
            onClick={() => store.openNewSession()}
          >
            <Icon name="plus" />
          </button>
        </div>

        {folders.length === 0 && (
          <div className="sidebar-empty">
            <p>No project folders yet.</p>
            <button className="btn small" onClick={() => void addFolder()}>
              <Icon name="folderPlus" /> Add a folder
            </button>
            <button className="btn small" onClick={() => store.openNewSession({ tab: "resume", everywhere: true })}>
              <Icon name="refresh" /> Load existing sessions
            </button>
          </div>
        )}

        {groups.map(({ folder, sessions: list }) => {
          if (filtering && list.length === 0) return null;
          const isCollapsed = collapsed.has(folder.id) && !filtering;
          const nested = nestSubagentSessions(list);
          const shown = expanded.has(folder.id) || filtering ? nested : nested.slice(0, GROUP_PREVIEW);
          return (
            <div key={folder.id} className={`folder-group${order.dragging === folder.id ? " is-dragging" : ""}${order.indicator?.id === folder.id ? (order.indicator.after ? " drop-after" : " drop-before") : ""}`}>
              <FolderHead
                dragHandle={order.handle(folder)}
                folder={folder}
                count={list.length}
                attention={list.filter(needsAttention).length}
                collapsed={isCollapsed}
                onToggle={() => {
                  const next = toggle(collapsed, folder.id);
                  setCollapsed(next);
                  saveCollapsed(next);
                }}
                onMenu={(e) =>
                  menu.open(e, `${folder.name} actions`, folderMenu(store, folder, {
                    listed: list.length,
                    // All of them, so the folder opens up to show what is ticked.
                    onPickAll: () => {
                      if (collapsed.has(folder.id)) {
                        const next = toggle(collapsed, folder.id);
                        setCollapsed(next);
                        saveCollapsed(next);
                      }
                      if (!expanded.has(folder.id)) setExpanded(toggle(expanded, folder.id));
                      setPicks(new Set([...picked, ...list.map((s) => s.id)]));
                    },
                  }))
                }
              />
              {!isCollapsed && (
                <div className="folder-sessions" id={`folder-${folder.id}`}>
                  {shown.map(({ session: s, depth }) => (
                    <SessionRow
                      key={s.id}
                      session={s}
                      depth={depth}
                      picked={picked.has(s.id)}
                      picking={picking}
                      onPickClick={(e) => pickClick(e, s.id)}
                      onMenu={(e) =>
                        picked.has(s.id)
                          ? menu.open(e, `${countSessions(picked.size)} selected`, selectionMenu(store, pickedSessions, clearPicks))
                          : menu.open(e, `${s.title} actions`, sessionMenu(store, s, { picking, onPick: () => pick(s.id) }))
                      }
                      onSubagentMenu={(e, a) => menu.open(e, `${a.name} actions`, [
                        ...(switchesToSubagents(store, s)
                          ? [
                              { label: "Open in terminal", onSelect: () => openSubagentTerminal(store, s, a.id) },
                              { label: "Back to main conversation", onSelect: () => openSubagentTerminal(store, s, null) },
                            ]
                          : [{ label: "Open session terminal", onSelect: () => openSubagentTerminal(store, s, null) }]),
                        {
                          label: "View sub-agent activity…",
                          onSelect: () => store.setSubagentView({ sessionId: s.id, subagentId: a.id }),
                        },
                      ])}
                    />
                  ))}
                  {!filtering && list.length > GROUP_PREVIEW && (
                    <button
                      className="show-more"
                      aria-expanded={expanded.has(folder.id)}
                      onClick={() => setExpanded(toggle(expanded, folder.id))}
                    >
                      {expanded.has(folder.id) ? "Show fewer" : `Show ${list.length - GROUP_PREVIEW} more`}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {filtering && groups.every((g) => g.sessions.length === 0) && (
          <p className="sidebar-note">
            {filter === "on_hold" && !query.trim() ? "No sessions on hold." : "No sessions match."}
          </p>
        )}
      </div>
      {picking && (
        <div className="pick-bar" role="group" aria-label="Selected sessions">
          <span role="status">{picked.size} selected</span>
          <div className="spacer" />
          <button
            className="btn small"
            disabled={pickedLive === 0}
            title={pickedLive === 0 ? "None of them are running" : `Stop ${countSessions(pickedLive)}`}
            onClick={() => stopSessions(store, pickedSessions)}
          >
            Stop
          </button>
          <button
            className="btn small danger"
            title={`${pickedLive > 0 ? "Stop and remove" : "Remove"} ${countSessions(picked.size)} from Termlab…`}
            onClick={() => removeSessions(store, pickedSessions, clearPicks)}
          >
            {pickedLive > 0 ? "Stop and remove" : "Remove"}
          </button>
          <button className="icon-btn small" aria-label="Clear selection" title="Clear selection (Esc)" onClick={clearPicks}>
            <Icon name="close" />
          </button>
        </div>
      )}
      <AnimeCard />
      <MusicCard />
      {menu.element}
    </nav>
  );
}

function FolderHead({
  dragHandle,
  folder,
  count,
  attention,
  collapsed,
  onToggle,
  onMenu,
}: {
  dragHandle: ReactNode;
  folder: Folder;
  count: number;
  attention: number;
  collapsed: boolean;
  onToggle(): void;
  onMenu(e: ReactMouseEvent): void;
}) {
  const store = useStore();
  return (
    <div className="folder-head" data-folder-head={folder.id} onContextMenu={onMenu}>
      {dragHandle}
      <button
        className="folder-toggle"
        aria-expanded={!collapsed}
        aria-controls={`folder-${folder.id}`}
        title={tildify(folder.path, store.home)}
        onClick={onToggle}
      >
        <span className={`chevron${collapsed ? "" : " open"}`} aria-hidden="true">
          <Icon name="chevron" size={12} />
        </span>
        <TruncatedText className="folder-name" text={folder.name} />
        {attention > 0 && (
          <span className="folder-attention" title={`${attention} need${attention === 1 ? "s" : ""} attention`}>
            {attention}
          </span>
        )}
        <span className="folder-count">{count}</span>
      </button>
      <button
        className="icon-btn small folder-add"
        aria-label={`New session in ${folder.name}`}
        title="New session here"
        onClick={() => store.openNewSession({ folderId: folder.id })}
      >
        <Icon name="plus" />
      </button>
    </div>
  );
}

/**
 * Whether Termlab can switch this session's terminal to one of its sub-agents. For Codex, an
 * outdated background service (kept while sessions run) doesn't know how yet.
 */
function switchesToSubagents(store: ReturnType<typeof useStore>, s: Session): boolean {
  return s.agent === "claude" || (s.agent === "codex" && !store.daemon.outdated);
}

/**
 * What a click on a sub-agent does. Agents whose terminal can't show a sub-agent get its
 * activity instead; Codex under an outdated service gets its terminal and how to fix that.
 */
function openSubagent(store: ReturnType<typeof useStore>, s: Session, subagentId: string) {
  if (switchesToSubagents(store, s) && s.live) {
    openSubagentTerminal(store, s, subagentId);
    return;
  }
  if (s.agent === "codex" && s.live) {
    openSubagentTerminal(store, s, null);
    store.toast("Restart the background service (in the header) to switch Codex's terminal to its sub-agents", "info");
    return;
  }
  store.select(s.id, { view: "focus" });
  store.setSubagentView({ sessionId: s.id, subagentId });
}

/**
 * Opens the session's terminal; for Claude Code and Codex, also switches it to the sub-agent's
 * own view (`null`: back to the main conversation), the way picking it in the agent's own list
 * would.
 */
function openSubagentTerminal(store: ReturnType<typeof useStore>, s: Session, subagentId: string | null) {
  store.setSubagentView(null);
  store.select(s.id, { view: "focus", tab: "terminal" });
  if (!switchesToSubagents(store, s) || !s.live) return;
  api.viewSubagent(s.id, subagentId).catch((e: unknown) => store.toast(errorText(e)));
}

/**
 * The folder's sessions with each one an agent started through Termlab's MCP server right
 * under the session that started it (`depth` levels in), when both are in the list.
 */
function nestSubagentSessions(list: Session[]): { session: Session; depth: number }[] {
  const ids = new Set(list.map((s) => s.id));
  const hasParent = (s: Session) => !!s.parent && s.parent !== s.id && ids.has(s.parent);
  const children = new Map<string, Session[]>();
  for (const s of list) {
    if (hasParent(s)) children.set(s.parent!, [...(children.get(s.parent!) ?? []), s]);
  }
  const out: { session: Session; depth: number }[] = [];
  const seen = new Set<string>();
  const visit = (s: Session, depth: number) => {
    if (seen.has(s.id)) return;
    seen.add(s.id);
    out.push({ session: s, depth });
    for (const c of children.get(s.id) ?? []) visit(c, depth + 1);
  };
  for (const s of list) if (!hasParent(s)) visit(s, 0);
  // Whatever a cycle of parents left out.
  for (const s of list) visit(s, 0);
  return out;
}

function SessionRow({ session: s, depth = 0, picked, picking, onPickClick, onMenu, onSubagentMenu }: {
  session: Session;
  /** How many sub-agent levels in (started by another session through the MCP server). */
  depth?: number;
  /** Ticked for a bulk action. */
  picked: boolean;
  /** Some session is ticked: rows say whether they are. */
  picking: boolean;
  /** True when the click ticked sessions rather than opening this one. */
  onPickClick(e: ReactMouseEvent): boolean;
  onMenu(e: ReactMouseEvent): void;
  onSubagentMenu(e: ReactMouseEvent, agent: SubAgent): void;
}) {
  const store = useStore();
  const selected = s.id === store.selectedId && store.view === "focus";
  // In one of the other panes.
  const shown = !selected && store.view === "focus" && store.paneIds.includes(s.id);
  const ref = useRef<HTMLButtonElement>(null);
  // Keep the selected session visible (e.g. when moving with PgUp / PgDn). Not when the app
  // picked it because the open one was removed: the list stays where you were working in it.
  const { selectedByFallback } = store;
  useEffect(() => {
    if (selected && !selectedByFallback) ref.current?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);
  // The daemon also retains recent history; the sidebar only shows active work.
  const subagents = s.live ? (s.subagents ?? []).filter((a) => a.running) : [];
  const tint = sessionColor(s.color);
  return (
    <>
    <button
      ref={ref}
      className={`session-row${selected ? " is-selected" : ""}${shown ? " is-shown" : ""}${picked ? " is-picked" : ""}${depth > 0 ? " is-child" : ""}${tint.className}`}
      style={depth > 0 ? { ...tint.style, ["--depth" as string]: Math.min(depth, 3) } : tint.style}
      title={depth > 0 ? "Started by the session above, as its sub-agent" : undefined}
      aria-current={selected ? "true" : undefined}
      aria-pressed={picking ? picked : undefined}
      aria-haspopup="menu"
      // Dragged onto the panes, it opens next to (or in place of) what's there.
      onPointerDown={store.view === "focus" ? (e) => beginSessionDrag(e, s) : undefined}
      onClick={(e) => {
        if (onPickClick(e)) return;
        // The session's own row stands for its main conversation, next to its sub-agents'.
        store.select(s.id, { view: "focus" });
        if (subagents.length > 0 && switchesToSubagents(store, s)) {
          api.viewSubagent(s.id, null).catch((e: unknown) => store.toast(errorText(e)));
        }
      }}
      onContextMenu={onMenu}
    >
      {picked ? (
        <span className="pick-mark" aria-hidden="true">
          <Icon name="check" size={14} />
        </span>
      ) : (
        <Monogram agent={s.agent} size={24} />
      )}
      <span className="row-text">
        <TruncatedText className="row-title" text={s.title} />
        <span className="row-meta">
          <Dot status={s.status} />
          <StatusText status={s.status} />
          <SessionLabels sessionId={s.id} />
        </span>
      </span>
      <span className="row-time">{relativeTime(s.lastActivityAt)}</span>
    </button>
    {subagents.length > 0 && (
      <ul className="subagents" aria-label={`Sub-agents of ${s.title}`}>
        {subagents.map((a) => (
          <li key={a.id}>
            <button
              className="subagent running"
              aria-haspopup="menu"
              title={
                switchesToSubagents(store, s)
                  ? `Open in ${s.title}'s terminal · Right-click for sub-agent activity`
                  : "View sub-agent activity · Right-click for more"
              }
              onClick={() => openSubagent(store, s, a.id)}
              onContextMenu={(e) => onSubagentMenu(e, a)}
            >
              <span className="subagent-dot" aria-hidden="true" />
              <TruncatedText
                className="subagent-label"
                text={a.description ? `${a.name} · ${a.description}` : a.name}
              />
              <span className="subagent-time">
                <span className="sr">Working for </span>
                {a.startedAt ? relativeTime(a.startedAt) : ""}
              </span>
            </button>
          </li>
        ))}
      </ul>
    )}
    </>
  );
}
