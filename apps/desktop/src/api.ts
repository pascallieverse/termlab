// Typed access to the Termlab daemon (through the Tauri commands in src-tauri/src).

import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type AgentId =
  | "claude"
  | "codex"
  | "vibe"
  | "antigravity"
  | "opencode"
  | "gemini"
  | "copilot"
  | "cursor"
  | "amp"
  | "qwen"
  | "droid"
  | "goose"
  | "crush"
  | "aider"
  | "shell";
export type SessionStatus = "needs_you" | "running" | "idle" | "done" | "error";
export type Billing = "subscription" | "api_key" | "unknown";
export type PermissionPreset = "ask_first" | "auto_edit" | "full_auto";
export type ApprovalChoice = "allow_once" | "allow_always" | "deny";

export interface Folder {
  id: number;
  name: string;
  path: string;
  addedAt: number;
  sortOrder: number;
}

/** A project's notes, shared by all of its sessions (kept by the app, see project_notes.rs). */
export interface ProjectNotes {
  text: string;
  /** When they were last saved; null when there are none. */
  updatedAt: number | null;
}

/**
 * Global instructions: one text every agent follows, kept between Termlab's marker lines in
 * each agent's own instructions file (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, …; see
 * global_instructions.rs). Agents that share a file (Gemini CLI and Antigravity) are one entry.
 */
export interface GlobalInstructions {
  text: string;
  updatedAt: number | null;
  files: InstructionsFile[];
}

export interface InstructionsFile {
  /** For turning it off: the agent it belongs to. */
  id: string;
  path: string;
  /** The agents that read it. */
  agents: AgentId[];
  /** Whether the text should go in it. */
  on: boolean;
  /** Termlab only writes files of installed agents. */
  state: "in_sync" | "outdated" | "not_installed" | "error";
  error: string | null;
}

/** A label the user made: a name and a colour (see sessionLabels.ts), put on any number of sessions. */
export interface Label {
  id: number;
  name: string;
  color: string;
}

/** Every label, and the labels of each session that has any (kept by the app, see labels.rs). */
export interface LabelBook {
  labels: Label[];
  /** Session id → the ids of its labels. */
  sessions: Record<string, number[]>;
}

export interface ApprovalOption {
  number: number;
  label: string;
  choice: ApprovalChoice | null;
}

export interface Approval {
  /** A permission prompt (answered with the buttons) or a question of the agent's own. */
  kind: "permission" | "question";
  question: string;
  detail: string | null;
  options: ApprovalOption[];
}

export interface Usage {
  contextTokens: number;
  contextWindow: number | null;
  totalTokens: number;
  costUsd: number | null;
  model: string | null;
}

/** One limit of the plan: a rolling window (five_hour, seven_day, …) and how much is used. */
export interface UsageWindow {
  id: string;
  /** A name for windows the UI doesn't know by id, e.g. "Current week (Fable)". */
  label?: string | null;
  usedPercentage: number;
  resetsAt: number | null;
}

export interface PlanUsage {
  agent: AgentId;
  windows: UsageWindow[];
  updatedAt: number;
  /** Whether the agent is signed in to its service, when known. */
  connected?: boolean | null;
  /** The plan's name as the service gives it. */
  plan?: string | null;
  /** Something to say instead of percentages, e.g. why there are none. */
  note?: string | null;
}

/** How busy the computer is at one moment. Percentages are of the whole computer. */
export interface SystemSample {
  at: number;
  cpuPercent: number;
  memoryUsed: number;
  /** Null where the GPU doesn't report it. */
  gpuPercent: number | null;
}

/** What the computer uses, read and remembered by the app (see monitor.rs). */
export interface SystemStats {
  memoryTotal: number;
  /** The last two minutes, oldest first; the last one is now. */
  history: SystemSample[];
  /** What each session's processes use; null unless asked for. */
  sessions: { id: string; cpuPercent: number; memory: number; processes: number }[] | null;
}

/** A sub-agent the agent started inside a session (Claude's Agent tool, Codex's spawned agents). */
export interface SubAgent {
  id: string;
  name: string;
  description: string | null;
  model: string | null;
  running: boolean;
  startedAt: number | null;
  lastActivityAt: number;
}

export interface Session {
  id: string;
  folderId: number;
  agent: AgentId;
  title: string;
  model: string | null;
  permissionMode: PermissionPreset | null;
  isolation: "checkout";
  agentSessionId: string | null;
  status: SessionStatus;
  exitCode: number | null;
  createdAt: number;
  lastActivityAt: number;
  billing: Billing;
  startCommit: string | null;
  transcriptPath: string | null;
  notify: boolean;
  onHold: boolean;
  origin: "termlab" | "imported" | "attached";
  /** A colour set inside the agent (Claude's /color): red, blue, green, yellow, purple, orange, pink or cyan. */
  color?: string | null;
  /** The session that started this one as its sub-agent, through Termlab's MCP server. */
  parent?: string | null;
  live: boolean;
  preview: string[];
  approval: Approval | null;
  usage: Usage | null;
  contextPercent: number | null;
  apiKeyVars: string[];
  /** Sub-agents of a running session: working now, or just finished. */
  subagents?: SubAgent[];
  /** A different version of the agent was installed after this session started; restarting runs it. */
  updateReady?: boolean;
  /** A newer release than the copy this session runs, which Termlab can install (npm, Homebrew). */
  updateAvailable?: string | null;
}

export interface Installed {
  agent: AgentId;
  path: string;
  version: string | null;
  loginBilling: Billing;
}

export interface AgentInfo {
  agent: AgentId;
  name: string;
  binary: string;
  installed: Installed | null;
  modelFlag: boolean;
  modelSuggestions: string[];
  canResume: boolean;
  canFork: boolean;
  hooks: boolean;
  verified: boolean;
  /** How to install it; null for what Termlab doesn't offer to install (the terminal). */
  install: InstallHint | null;
  /** The permission presets it can honour; the daemon refuses the others. */
  permissions: PermissionPreset[];
  /** Whether it can start with a first message (a hand-off's brief). */
  initialPrompt: boolean;
  /** A newer version than the installed one, once Settings has looked online. */
  updateAvailable: string | null;
  /** What Update runs for the installed copy; null when Termlab can't update it. */
  updateCommand: string | null;
  /** What Uninstall runs; null for a copy Termlab doesn't know how to remove. */
  uninstallCommand: string | null;
}

export interface InstallHint {
  /** The vendor's install command for this platform; null where it has none. */
  command: string | null;
  url: string;
}

export type AgentAction = "install" | "update" | "uninstall";

/** An install, update or uninstall started from Settings › Agents. */
export interface AgentInstall {
  agent: AgentId;
  action: AgentAction;
  command: string;
  state: "running" | "done" | "failed";
  output: string;
  startedAt: number;
  finishedAt: number | null;
}

export interface ChangedFile {
  path: string;
  added: number | null;
  deleted: number | null;
  untracked: boolean;
}

export interface SessionDetails {
  cwd: string;
  branch: string | null;
  files: ChangedFile[];
  usage: Usage | null;
  contextPercent: number | null;
  resumeCommand: string | null;
  canFork: boolean;
  canResume: boolean;
}

export interface TimelineEntry {
  at: number;
  kind: "prompt" | "tool" | "message" | "hook";
  text: string;
}

export interface PastSession {
  agent: AgentId;
  agentSessionId: string;
  title: string;
  cwd: string;
  lastActivityAt: number;
  path: string;
}

export interface Discovered extends PastSession {
  /** Set when the folder has been added to Termlab. */
  folderId: number | null;
  termlabSession: string | null;
  /** The agent is running this session right now, outside Termlab. */
  runningElsewhere: boolean;
}

export interface ExternalSession {
  agent: AgentId;
  agentSessionId: string;
  shortId: string | null;
  name: string | null;
  cwd: string;
  kind: "background" | "interactive";
  status: SessionStatus | null;
  startedAt: number;
  folderId: number | null;
  attachable: boolean;
  termlabSession: string | null;
}

export interface ImportSummary {
  imported: number;
  alreadyPresent: number;
  foldersAdded: number;
  skipped: number;
}

export interface TermSize {
  cols: number;
  rows: number;
}

export type StartMode =
  | { kind: "new" }
  | { kind: "resume"; agentSessionId: string }
  | { kind: "fork"; agentSessionId: string };

export interface StartRequest {
  folderId: number;
  agent: AgentId;
  model?: string | null;
  permission: PermissionPreset;
  firstMessage?: string | null;
  size?: TermSize | null;
  notify?: boolean;
  title?: string | null;
  mode?: StartMode;
}

export type CoreEvent =
  | { type: "sessionUpdated"; session: Session }
  | { type: "sessionRemoved"; id: string }
  | { type: "foldersChanged" };

/** What a look for a newer Termlab found. */
export interface UpdateCheck {
  /** False in builds that weren't set up for updates (development builds among them). */
  supported: boolean;
  currentVersion: string;
  /** The newer version, when there is one. */
  version: string | null;
  notes: string | null;
}

export interface DaemonStatus {
  connected: boolean;
  message: string | null;
  /** Connected to a background service from an older build, kept for its sessions. */
  outdated?: boolean;
}

/** Remote access: this computer linked to your own Termlab server (see termlabd's remote.rs). */
export type RemoteState = "unpaired" | "connecting" | "connected" | "no_plan" | "error";

export interface RemoteStatus {
  state: RemoteState;
  serverUrl: string | null;
  machineName: string | null;
  accountName: string | null;
  plan: string | null;
  error: string | null;
  /** Sessions this computer currently shows remotely. */
  sessions: number;
  /** Browsers watching a terminal right now. */
  viewers: number;
  defaultMachineName: string;
}

/** The linked server's answer to a `remoteCall`, as it came. */
export interface RemoteReply {
  status: number;
  body: unknown;
}

export type RemoteSettings = {
  /** While linked, the computer doesn't fall asleep when idle. */
  keepAwake: boolean;
};

export type ScreenStatus = {
  supported: boolean;
  os: "macos" | "windows" | "linux" | string;
  /** Linux: a Wayland session (the desktop approves screen sharing once, instead of permissions). */
  wayland: boolean;
  enabled: boolean;
  /** Ask on this computer before each session. */
  confirm: boolean;
  screenAllowed: boolean;
  inputAllowed: boolean;
  /** The session running now. */
  active: { pid: number; startedAt: number; viewer: string } | null;
};

/** Fields an older background service doesn't send (it keeps running across app updates
 *  while sessions live): what it did before they existed. */
function withAgentDefaults(list: AgentInfo[]): AgentInfo[] {
  return list.map((a) => ({
    ...a,
    install: a.install ?? null,
    permissions: a.permissions ?? ["ask_first", "auto_edit", "full_auto"],
    initialPrompt: a.initialPrompt ?? true,
    updateAvailable: a.updateAvailable ?? null,
    updateCommand: a.updateCommand ?? null,
    uninstallCommand: a.uninstallCommand ?? null,
  }));
}

function call<T>(method: string, params?: unknown): Promise<T> {
  const request = params === undefined ? { method } : { method, params };
  return invoke<T>("daemon_call", { request });
}

/** One agent's registration of Termlab's MCP server (Settings › Sub-agents). */
export interface McpClient {
  agent: AgentId;
  installed: boolean;
  registered: boolean;
  registeredCommand: string | null;
  /** Registered with another copy of Termlab than this one. */
  outdated: boolean;
}

export interface McpSetup {
  /** The program and arguments that run the server. */
  command: string[];
  clients: McpClient[];
}

export const api = {
  readProjectEnv: (cwd: string) => invoke<string | null>("read_project_env", { cwd }),
  saveProjectEnv: (cwd: string, content: string, original: string | null) =>
    invoke<null>("save_project_env", { cwd, content, original }),
  moveFolder: (id: number, before: number | null) => call<null>("moveFolder", { id, before }),
  listFolders: () => call<Folder[]>("listFolders"),
  addFolder: (path: string) => call<Folder>("addFolder", { path }),
  removeFolder: (id: number) => call<null>("removeFolder", { id }),
  /** A project's notes, by its folder's path. */
  readProjectNotes: (project: string) => invoke<ProjectNotes>("read_project_notes", { project }),
  /** The picture behind the terminals; empty when there is none. */
  backgroundImage: () => invoke<ArrayBuffer>("background_image"),
  /** Makes a copy of the file at `path` that picture, and returns it. */
  setBackgroundImage: (path: string) => invoke<ArrayBuffer>("set_background_image", { path }),
  removeBackgroundImage: () => invoke<null>("remove_background_image"),
  readLabels: () => invoke<LabelBook>("read_labels"),
  /** Makes a label (`id` null) or changes one's name and colour. */
  saveLabel: (id: number | null, name: string, color: string) =>
    invoke<{ label: Label; book: LabelBook }>("save_label", { id, name, color }),
  /** Removes a label, from every session too. */
  deleteLabel: (id: number) => invoke<LabelBook>("delete_label", { id }),
  /** Replaces one session's labels. */
  setSessionLabels: (session: string, labels: number[]) =>
    invoke<LabelBook>("set_session_labels", { session, labels }),
  /** Settings › Remote access: keep this computer awake while it's linked. */
  remoteSettings: () => invoke<RemoteSettings>("remote_settings"),
  remoteSettingsSet: (keepAwake: boolean) => invoke<RemoteSettings>("remote_settings_set", { keepAwake }),
  /** Remote screen sharing: the switch, macOS permissions and the session running now. */
  screenStatus: () => invoke<ScreenStatus>("screen_status"),
  screenSet: (enabled: boolean, confirm: boolean) => invoke<ScreenStatus>("screen_set", { enabled, confirm }),
  screenRequestPermission: (kind: "screen" | "input") => invoke<null>("screen_request_permission", { kind }),
  screenStop: () => invoke<null>("screen_stop"),
  /** The global instructions and where each agent's file stands. `installed`: the agents to write for. */
  globalInstructions: (installed: AgentId[]) => invoke<GlobalInstructions>("global_instructions", { installed }),
  /** Saves them and writes every installed agent's file to match (blank text takes them out). */
  saveGlobalInstructions: (text: string, off: string[], installed: AgentId[]) =>
    invoke<GlobalInstructions>("save_global_instructions", { text, off, installed }),
  /** Writes the files to match what's saved, e.g. once an agent is installed. */
  applyGlobalInstructions: (installed: AgentId[]) =>
    invoke<GlobalInstructions>("apply_global_instructions", { installed }),
  /** Replaces a project's notes; blank text removes them. */
  saveProjectNotes: (project: string, text: string) =>
    invoke<ProjectNotes>("save_project_notes", { project, text }),
  agents: () => call<AgentInfo[]>("agents").then(withAgentDefaults),
  /** Each agent's subscription plan limits, as last reported (none: an empty list). */
  planUsage: () => call<unknown>("planUsage").then(asUsageList),
  /** Asks the agents for fresh limits in the background; answers with the current ones. */
  refreshPlanUsage: () => call<unknown>("refreshPlanUsage").then(asUsageList),
  refreshAgents: () => call<AgentInfo[]>("refreshAgents").then(withAgentDefaults),
  mcpSetup: () => call<McpSetup>("mcpSetup"),
  setMcp: (agent: AgentId, on: boolean) => call<McpSetup>("setMcp", { agent, on }),
  /** Starts installing an agent's CLI in the background; answers with its progress. */
  installAgent: (agent: AgentId) => call<AgentInstall>("installAgent", { agent }),
  upgradeAgent: (agent: AgentId) => call<AgentInstall>("upgradeAgent", { agent }),
  uninstallAgent: (agent: AgentId) => call<AgentInstall>("uninstallAgent", { agent }),
  /** Looks online for newer versions (`force`: now, and looks for agents again). */
  checkAgentUpdates: (force: boolean) => call<AgentInfo[]>("checkAgentUpdates", { force }).then(withAgentDefaults),
  agentInstalls: () =>
    call<AgentInstall[]>("agentInstalls").then((l) => l.map((i) => ({ ...i, action: i.action ?? "install" }))),
  session: (id: string) => call<Session>("session", { id }),
  listSessions: () => call<Session[]>("listSessions"),
  previewCommand: (request: StartRequest, id: string) =>
    call<string>("previewCommand", { request: withDefaults(request), id }),
  startSession: (request: StartRequest, id?: string) =>
    call<Session>("startSession", { request: withDefaults(request), id: id ?? null }),
  restart: (id: string, size?: TermSize) => call<Session>("restart", { id, size: size ?? null }),
  /** Asks the agent to restart a background session it runs itself (one Termlab is attached to). */
  respawn: (id: string) => call<null>("respawn", { id }),
  /** Updates the copy of the agent this session runs; answers the version now installed. */
  updateAgent: (id: string) => call<string | null>("updateAgent", { id }),
  fork: (id: string) => call<Session>("fork", { id, size: null }),
  handoffMessage: (id: string) => call<string>("handoffMessage", { id }),
  handOff: (id: string, agent: AgentId, permission: PermissionPreset, model: string | null) =>
    call<Session>("handOff", { id, agent, permission, model, size: null }),
  write: (id: string, data: string) => call<null>("write", { id, data }),
  writeBytes: (id: string, data: number[]) => call<null>("writeBytes", { id, data }),
  sendMessage: (id: string, text: string) => call<null>("sendMessage", { id, text }),
  broadcast: (folderId: number, text: string) => call<number>("broadcast", { folderId, text }),
  answer: (id: string, choice: ApprovalChoice) => call<null>("answer", { id, choice }),
  resize: (id: string, cols: number, rows: number) => call<null>("resize", { id, cols, rows }),
  stop: (id: string) => call<null>("stop", { id }),
  stopIdle: (folderId: number) => call<number>("stopIdle", { folderId }),
  deleteSession: (id: string) => call<null>("delete", { id }),
  setTitle: (id: string, title: string) => call<null>("setTitle", { id, title }),
  setOnHold: (id: string, onHold: boolean) => call<null>("setOnHold", { id, onHold }),
  details: (id: string) => call<SessionDetails>("details", { id }),
  diff: (id: string) => call<string>("diff", { id }),
  timeline: (id: string) => call<TimelineEntry[]>("timeline", { id }),
  /** Switches Claude's terminal to one of its sub-agents (null: back to the main conversation). */
  viewSubagent: (id: string, subagent: string | null) => call<null>("viewSubagent", { id, subagent }),
  /** What one of a session's sub-agents did. */
  subagentTimeline: (id: string, subagent: string) =>
    call<TimelineEntry[]>("subagentTimeline", { id, subagent }),
  discover: (folderId: number | null, everywhere = false) =>
    call<Discovered[]>("discover", { folderId, everywhere }),
  external: () => call<ExternalSession[]>("external"),
  importSessions: (items: PastSession[]) => call<ImportSummary>("import", { items }),
  attachExternal: (agent: AgentId, agentSessionId: string) =>
    call<Session>("attachExternal", { agent, agentSessionId, size: null }),

  /** Streams scrollback (after a terminal reset) then live output, as raw bytes. */
  attach(id: string, onData: (bytes: Uint8Array) => void) {
    const channel = new Channel<ArrayBuffer | number[]>();
    channel.onmessage = (msg) => onData(new Uint8Array(msg));
    return invoke<{ exited: { code: number; success: boolean } | null }>("attach_session", {
      id,
      onOutput: channel,
    });
  },
  detach: (id: string) => invoke<null>("detach_session", { id }),
  daemonStatus: () => invoke<DaemonStatus>("daemon_status"),
  /** Restarts an outdated background service; the new one resumes its sessions. */
  restartDaemon: () => invoke<null>("restart_daemon"),
  /**
   * Shows a music service (YouTube Music or Spotify: its own site, in its own web view) over
   * `rect` of the window, in CSS pixels. `zoom` below 1 shrinks the page to fit the sidebar.
   */
  musicDock: (service: MusicService, rect: { x: number; y: number; width: number; height: number }, zoom: number) =>
    invoke<null>("music_dock", { service, rect, zoom }),
  /** Sets the docked page's volume, 0 to 100. */
  musicVolume: (service: MusicService, volume: number) => invoke<null>("music_volume", { service, volume }),
  /** Moves the docked page: back one page, to the service's home, or reloads it. */
  musicNavigate: (service: MusicService, action: "back" | "home" | "reload") =>
    invoke<null>("music_navigate", { service, action }),
  /** Hides it; the music keeps playing. */
  musicHide: (service: MusicService) => invoke<null>("music_hide", { service }),
  /** Closes the service's page, which stops its music (for the service that isn't chosen). */
  musicClose: (service: MusicService) => invoke<null>("music_close", { service }),
  /** What's playing there; null when it hasn't been opened or nothing has played. */
  musicState: (service: MusicService) => invoke<DockedMusicState | null>("music_state", { service }),
  /** Whether the docked page is one for signing in to the service (it needs the enlarged view). */
  musicSigningIn: (service: MusicService) => invoke<boolean | null>("music_signing_in", { service }),
  musicControl: (service: MusicService, action: "playPause" | "pause" | "next" | "previous") =>
    invoke<null>("music_control", { service, action }),
  /**
   * Plays a YouTube player address (www.youtube-nocookie.com/embed/…) in the stations' own
   * web view. It's out of view until placed.
   */
  stationOpen: (src: string) => invoke<null>("station_open", { src }),
  /** Places the stations' view over `rect` of the window (CSS pixels), or out of view for null; it keeps playing. */
  stationPlace: (rect: { x: number; y: number; width: number; height: number } | null) =>
    invoke<null>("station_place", { rect }),
  /** Sends the player a message of its postMessage protocol (JSON). */
  stationPost: (message: string) => invoke<null>("station_post", { message }),
  /** The player's messages since the last call (JSON strings), oldest first. */
  stationEvents: () => invoke<string[]>("station_events"),
  /** Stops the player. */
  stationStop: () => invoke<null>("station_stop"),
  /** The video a YouTube channel is live-streaming now (for the sidebar's music stations). */
  youtubeLiveVideo: (channel: string) => invoke<string | null>("youtube_live_video", { channel }),
  /** Up to `limit` general-rated Danbooru posts with up to two more tags, as Danbooru's JSON (asked natively: see commands.rs).
   *  `page` is "b<id>" (the posts just below that id, newest first) or "a<id>" (just above it, oldest first). */
  danbooruPosts: (tags: string[], minScore: number, page: string, limit: number) =>
    invoke<string>("danbooru_posts", { tags, minScore, page, limit }),
  /** Danbooru's tag suggestions for a partly typed search, as Danbooru's JSON. */
  danbooruAutocomplete: (query: string) => invoke<string>("danbooru_autocomplete", { query }),
  /** Turns measuring on or off. While on, it goes on when the window can't be seen. */
  systemMonitor: (on: boolean) => invoke<null>("system_monitor", { on }),
  /** What the computer is using now, and was just before; with `sessions`, also what each session accounts for. */
  systemStats: (sessions: boolean) => invoke<SystemStats>("system_stats", { sessions }),
  /** The computer's output volume, 0 to 100; null where it can't be read. */
  systemVolume: () => invoke<number | null>("system_volume"),
  setSystemVolume: (volume: number) => invoke<null>("set_system_volume", { volume }),
  /** Opens a web link in the user's browser, or a local file:// one. */
  openExternal: (url: string) => invoke<null>("open_external", { url }),
  /** Opens the target of the agent's newest Markdown link with this label; false if none. */
  openTranscriptLink: (transcript: string, label: string) =>
    invoke<boolean>("open_transcript_link", { transcript, label }),
  remoteStatus: () => call<RemoteStatus>("remoteStatus"),
  remotePair: (serverUrl: string, code: string, machineName: string) =>
    call<RemoteStatus>("remotePair", { request: { serverUrl, code, machineName } }),
  remoteUnpair: () => call<RemoteStatus>("remoteUnpair"),
  /** A call to the linked server for this computer's schedules and incoming webhooks; the
   *  background service adds the computer's token and only allows those paths. */
  remoteCall: (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown) =>
    call<RemoteReply>("remoteCall", { call: { method, path, body: body ?? null } }),
  updateCheck: () => invoke<UpdateCheck>("update_check"),
  updateInstall: () => invoke<null>("update_install"),
  openInTerminal: (cwd: string, command: string) =>
    invoke<null>("open_in_terminal", { cwd, command }),
};

function withDefaults(r: StartRequest): StartRequest {
  return {
    model: null,
    firstMessage: null,
    size: null,
    notify: true,
    title: null,
    mode: { kind: "new" },
    ...r,
  };
}

export function onCoreEvent(handler: (e: CoreEvent) => void): Promise<UnlistenFn> {
  return listen<CoreEvent>("core-event", (e) => handler(e.payload));
}

export function onResync(handler: () => void): Promise<UnlistenFn> {
  return listen("core-resync", () => handler());
}

export function onDaemonStatus(handler: (s: DaemonStatus) => void): Promise<UnlistenFn> {
  return listen<DaemonStatus>("daemon-status", (e) => handler(e.payload));
}

export function errorText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}

/** A music service Termlab can dock in the sidebar. */
export type MusicService = "ytm" | "spotify";

export interface DockedMusicState {
  title: string;
  artist: string;
  artwork: string | null;
  playing: boolean;
  /** The player's volume, 0 to 100 (0 when muted); null when unknown. */
  volume?: number | null;
}

/** An older background service answered with one object or null instead of a list. */
function asUsageList(value: unknown): PlanUsage[] {
  if (Array.isArray(value)) return value as PlanUsage[];
  return value ? [value as PlanUsage] : [];
}
