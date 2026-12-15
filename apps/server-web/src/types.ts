// The shapes in docs/server-protocol.md.

export type SessionStatus = 'needs_you' | 'running' | 'idle' | 'done' | 'error';

export type ApprovalChoice = 'allow_once' | 'allow_always' | 'deny';

export type Approval = {
    kind: 'permission' | 'question';
    question: string;
    detail: string | null;
    options: { choice: ApprovalChoice | null; label: string }[];
};

export type ChangedFile = { path: string; added: number; removed: number };

export type RemoteSession = {
    id: string;
    machine_id: number;
    machine: string;
    project: string;
    /** The project folder's path on the machine (Termlab 0.2.9+); its notes are keyed by it. */
    directory?: string | null;
    /** The project's place in Termlab's sidebar, and when the session started (0.2.9+). */
    project_order?: number | null;
    created_at?: number | null;
    /** The project folder's id on its machine (0.2.9+). */
    folder_id?: number | null;
    /** Put on hold in Termlab: listed under On hold only (0.2.9+). */
    on_hold?: boolean;
    /** Its process runs (Termlab 0.2.30+). Present: the machine takes rename, restart, fork and remove. */
    live?: boolean | null;
    /** It can be resumed (or restarted on its conversation), and forked (0.2.30+). */
    can_resume?: boolean | null;
    can_fork?: boolean | null;
    title: string;
    agent: string;
    model: string | null;
    branch: string | null;
    status: SessionStatus;
    approval: Approval | null;
    preview: string[];
    tokens: number | null;
    context_pct: number | null;
    changed_files: ChangedFile[];
    status_changed_at: string | null;
    updated_at: string;
};

export type Machine = {
    id: number;
    name: string;
    os: string | null;
    version: string | null;
    online: boolean;
    last_seen_at: string | null;
    sessions: number;
    running: number;
    /** Its Termlab syncs project notes. */
    notes_sync?: boolean;
    /** Screen sharing (Termlab 0.2.11+); null or absent: its Termlab can't share its screen. */
    screen?: MachineScreen | null;
};

export type MachineScreen = {
    /** This computer's operating system is supported. */
    supported: boolean;
    /** Switched on in its Termlab (only there: the server can't switch it on). */
    enabled: boolean;
    /** Screen sessions running now. */
    active: number;
};

/** A project folder on a machine, in Termlab's sidebar order (0.2.9+). */
export type Project = { id: number; name: string; path: string; order: number };

/** An agent installed on a machine, that sessions can be started with. */
export type AgentChoice = {
    agent: string;
    name: string;
    model_flag: boolean;
    models: string[];
    /** The presets the agent can honour (missing from older machines: all). */
    permissions?: PermissionPreset[];
    /** Whether it can start with a first message (missing from older machines: yes). */
    initial_prompt?: boolean;
};

/** `wanted` if the agent can run that way, else the first preset it can. */
export function effectivePermission(wanted: PermissionPreset, agent: AgentChoice | undefined): PermissionPreset {
    const allowed = agent?.permissions;
    if (!allowed || allowed.length === 0 || allowed.includes(wanted)) return wanted;
    return allowed[0];
}

export type MachineProjects = { machine_id: number; projects: Project[]; agents: AgentChoice[] };

export type PermissionPreset = 'ask_first' | 'auto_edit' | 'full_auto';

export type StartSessionRequest = {
    folder_id: number;
    agent: string;
    permission: PermissionPreset;
    model?: string | null;
    message?: string | null;
    /** Notify when it needs input (Termlab 0.2.10+; before, always). */
    notify?: boolean;
};

/** How busy a computer is at one moment (camelCase, as in the app). Percentages are of the whole computer. */
export type SystemSample = {
    at: number;
    cpuPercent: number;
    memoryUsed: number;
    /** Null where the GPU doesn't report it. */
    gpuPercent: number | null;
};

/** What one session's processes use (its agent and everything it started). */
export type SessionShare = { id: string; cpuPercent: number; memory: number; processes: number };

/** A machine's system monitor (Termlab 0.2.30+), measured while a page shows it. */
export type MachineSystem = {
    memoryTotal: number;
    /** The last two minutes, oldest first. */
    history: SystemSample[];
    sessions: SessionShare[] | null;
};

/** This server's version and the latest Termlab release (the server looks every six hours). */
export type Updates = {
    current: string;
    /** False when the server was started with TERMLAB_UPDATE_CHECK=false. */
    enabled: boolean;
    latest: { version: string; url: string; published_at: string | null; checked_at: string } | null;
    /** The latest release is newer than this server. */
    available: boolean;
    install: 'docker' | 'binary';
    arch: string;
};

/** A project's notes, as the machine last reported them. */
export type ProjectNotes = {
    machine_id: number;
    path: string;
    text: string;
    updated_at: number | null;
};

export type UsageWindow = {
    id: string;
    label?: string | null;
    usedPercentage: number;
    resetsAt: number | null;
};

/** An agent's subscription plan usage, as Termlab reports it (camelCase, as in the app). */
export type PlanUsage = {
    agent: string;
    windows: UsageWindow[];
    updatedAt: number;
    connected?: boolean | null;
    plan?: string | null;
    note?: string | null;
};

export type WebhookMethod = 'POST' | 'PUT' | 'PATCH' | 'GET';

/** none, a bearer token, basic auth (name: user) or a header of your own (name: header). */
export type WebhookAuthType = 'none' | 'bearer' | 'basic' | 'header';

export type WebhookEndpoint = {
    id: number;
    url: string;
    description: string | null;
    events: string[];
    enabled: boolean;
    health: 'healthy' | 'failing' | 'disabled';
    last_delivery_at: string | null;
    method: WebhookMethod;
    headers: { name: string; value: string }[];
    /** The secret never comes back; `set` says one is saved. */
    auth: { type: WebhookAuthType; name: string | null; set: boolean };
};

/** A session label made in Termlab on a computer (Termlab 0.2.14+ reports them). */
export type SessionLabel = { id: number; name: string; color: string };

/** An incoming webhook: a secret URL that starts a session when it's called. */
export type IncomingHook = {
    id: number;
    name: string;
    machine_id: number;
    machine: string | null;
    /** The fixed project; with a project template, the one used when the request's doesn't match. Null: none. */
    folder_id: number | null;
    folder_path: string | null;
    project: string | null;
    /** That project folder is gone from the computer: calls that need it fail until it's edited. */
    project_missing: boolean;
    /** Picks the project from the request (a name, folder name or path); blank: always the fixed one. */
    project_template: string;
    /** Labels every session gets: ids of the computer's labels. */
    label_ids: number[];
    /** Label names from the request: a JSON list, or separated by commas. */
    labels_template: string;
    /** Make labels the request names that don't exist yet (grey). */
    create_labels: boolean;
    agent: string;
    permission: PermissionPreset;
    model: string | null;
    /** Templates: {{body}}, {{body.a.b}}, {{query.x}}, {{headers.x}}. */
    title: string;
    message: string;
    notify: boolean;
    enabled: boolean;
    last_call_at: string | null;
    /** The URL's start; the full URL is fetched on request. Null for a schedule. */
    url_hint: string | null;
    /** A webhook starts when its URL is called; a schedule when its time comes. */
    kind: 'webhook' | 'schedule';
    /** The ready-made webhook it was made from (hook-presets.ts), or blank. */
    preset: string;
    /** Webhooks: a call starts a session only when this, filled in, is one of filter_values. */
    filter_template: string;
    /** Separated by commas or lines; any capitals. */
    filter_values: string;
    /** Schedules: five cron fields, in `timezone` (IANA). */
    schedule: string;
    timezone: string;
    /** Schedules: skip a run while the last session it started is still running or waiting. */
    skip_busy: boolean;
    /** Schedules: the next run (UTC); null while turned off. */
    next_run_at: string | null;
    /** Schedules: the next few runs, with the schedule's own offset. */
    next_runs: string[];
};

export type IncomingCall = {
    id: number;
    ip: string | null;
    status: 'pending' | 'started' | 'failed' | 'offline' | 'disabled' | 'no_answer' | 'skipped' | 'missed';
    /** url: its URL was called; schedule: its time came; manual: Run now. */
    via: 'url' | 'schedule' | 'manual';
    session_id: string | null;
    error: string | null;
    created_at: string;
};

export type WebhookDelivery = {
    id: number;
    event: string;
    response_code: string | null;
    ok: boolean;
    pending: boolean;
    attempt: number;
    duration_ms: number | null;
    created_at: string;
    delivered_at: string | null;
};

export type ServerState = {
    setup_required: boolean;
    signed_in: boolean;
    version: string;
    server_name: string;
    vapid_public_key: string | null;
};

export type TotpEnrolment = {
    totp_secret: string;
    otpauth_url: string;
    qr_svg: string;
};

export type DeviceSession = {
    id: number;
    user_agent: string | null;
    ip: string | null;
    created_at: string;
    last_seen_at: string | null;
    current: boolean;
};

export type AuditEntry = {
    id: number;
    action: string;
    detail: string | null;
    machine: string | null;
    session_title: string | null;
    ip: string | null;
    created_at: string;
};
