# Termlab server: API and protocol

`termlab-server` is a self-hosted server that gives one person remote access to their own
Termlab computers (browser and phone), sends webhooks when sessions change, and starts
sessions when an incoming webhook is called or a schedule's time comes. Everything
here is served by one binary (`crates/termlab-server`). The web UI (`apps/server-web`) is
embedded in it and uses only the API below.

All JSON uses snake_case. Times are ISO 8601 strings in UTC. Errors are
`{ "message": "…" }` with a 4xx/5xx status.

## Shapes

```ts
type SessionStatus = "needs_you" | "running" | "idle" | "done" | "error";
type ApprovalChoice = "allow_once" | "allow_always" | "deny";

type Approval = {
  kind: "permission" | "question";
  question: string;
  detail: string | null;
  options: { choice: ApprovalChoice | null; label: string }[];
};

type SessionView = {
  id: string;               // Termlab's session uuid
  machine_id: number;
  machine: string;          // machine name
  project: string;
  directory?: string | null; // the project folder's path (Termlab 0.2.9+); keys its notes
  project_order?: number | null; // the project's place in Termlab's sidebar (0.2.9+)
  created_at?: number | null;    // when the session started, ms (0.2.9+); newest first
  folder_id?: number | null;     // the project folder's id on the machine (0.2.9+)
  on_hold?: boolean;             // held in Termlab; listed under On hold only (0.2.9+)
  live?: boolean | null;         // its process runs (0.2.30+; its presence means the machine
  can_resume?: boolean | null;   //   takes rename, restart, fork and remove)
  can_fork?: boolean | null;
  title: string;
  agent: string;            // claude | codex | vibe | antigravity | opencode | gemini | copilot | grok (cursor from an older Termlab) | amp | qwen | droid | goose | crush | aider | shell
  model: string | null;
  branch: string | null;
  status: SessionStatus;
  approval: Approval | null;
  preview: string[];        // last ≤12 screen lines
  tokens: number | null;
  context_pct: number | null;
  changed_files: { path: string; added: number; removed: number }[];
  status_changed_at: string | null;
  updated_at: string;
};

type Machine = {
  id: number;
  name: string;
  os: string | null;
  version: string | null;   // Termlab version
  online: boolean;
  last_seen_at: string | null;
  sessions: number;
  running: number;          // running + needs_you
  notes_sync: boolean;      // its Termlab syncs project notes
  // Screen sharing (Termlab 0.2.11+); null: its Termlab can't share its screen.
  screen: { supported: boolean; enabled: boolean; active: number } | null;
};

type ProjectNotes = {
  machine_id: number;
  path: string;             // the project folder, as in SessionView.directory
  text: string;
  updated_at: number | null; // ms since the epoch
};

type MachineProjects = {
  machine_id: number;
  projects: { id: number; name: string; path: string; order: number }[]; // sidebar order
  agents: {                 // installed only
    agent: string; name: string; model_flag: boolean; models: string[];
    permissions: ("ask_first" | "auto_edit" | "full_auto")[]; // presets it can honour (missing: all)
    initial_prompt: boolean;  // can start with a first message (missing: true)
  }[];
};

// As Termlab reports it (camelCase, like the desktop app's own API).
type PlanUsage = {
  agent: string;
  windows: { id: string; label?: string | null; usedPercentage: number; resetsAt: number | null }[];
  updatedAt: number;
  connected?: boolean | null;
  plan?: string | null;
  note?: string | null;
};

type WebhookEndpoint = {
  id: number; url: string; description: string | null; events: string[];
  enabled: boolean; health: "healthy" | "failing" | "disabled"; last_delivery_at: string | null;
  method: "POST" | "PUT" | "PATCH" | "GET";
  headers: { name: string; value: string }[];
  // name: the user (basic) or the header's name (header). The secret is never returned.
  auth: { type: "none" | "bearer" | "basic" | "header"; name: string | null; set: boolean };
};

type IncomingHook = {
  id: number; name: string; machine_id: number; machine: string | null;
  // The fixed project; with project_template, the one used when the request's doesn't
  // match. null: none (only with project_template).
  folder_id: number | null; folder_path: string | null; project: string | null;
  project_missing: boolean;   // that folder is gone from the computer: calls needing it fail
  project_template: string;   // "" or a template naming the project, e.g. "{{body.repo}}"
  label_ids: number[];        // labels every session gets (the computer's label ids)
  labels_template: string;    // "" or label names from the request
  create_labels: boolean;     // make labels the request names that don't exist yet (grey)
  agent: string; permission: "ask_first" | "auto_edit" | "full_auto"; model: string | null;
  title: string; message: string;   // templates, see "Incoming webhooks"
  notify: boolean; enabled: boolean; last_call_at: string | null;
  url_hint: string | null;    // the URL's start; POST …/url for all of it. null for a schedule
  kind: "webhook" | "schedule";   // its URL starts it, or the server's clock does
  preset: string;             // the web page's ready-made webhook it came from, or ""
  filter_template: string;    // webhooks: "" or a template; see "Only when" below
  filter_values: string;      // the values that start a session, separated by commas or lines
  schedule: string;           // schedules: five cron fields, e.g. "0 9 * * 1-5"
  timezone: string;           // schedules: an IANA name, e.g. "Europe/Amsterdam"
  skip_busy: boolean;         // schedules: skip a run while its last session is running or needs_you
  next_run_at: string | null; // schedules: the next run (UTC); null while turned off
  next_runs: string[];        // schedules: the next 3 runs, with the schedule's own UTC offset
};

type IncomingCall = {
  id: number; ip: string | null; session_id: string | null; error: string | null; created_at: string;
  status: "pending" | "started" | "failed" | "offline" | "disabled" | "no_answer" | "skipped" | "missed";
  via: "url" | "schedule" | "manual";   // its URL was called, its time came, or Run now
};

type WebhookDelivery = {
  id: number; event: string; response_code: string | null; ok: boolean; pending: boolean;
  attempt: number; duration_ms: number | null; created_at: string; delivered_at: string | null;
};
```

## Browser API

Signed-in requests carry the `termlab_session` cookie (HttpOnly, SameSite=Strict, Secure
unless the public URL is plain http). Every request other than GET must send the header
`X-Termlab-Request: 1` (CSRF guard); without it the server answers 403.

### Setup and sign-in

| Request | Answer |
|---|---|
| `GET /api/state` | `{ setup_required, signed_in, version, server_name, vapid_public_key }` |
| `POST /api/setup/start { setup_token }` | `{ totp_secret, otpauth_url, qr_svg }`. Only while no owner exists; the setup token is printed to the server's console/log at start. |
| `POST /api/setup/finish { setup_token, password, totp_code }` | 204 + session cookie. Password ≥ 12 characters. |
| `POST /api/login { password, totp_code }` | 204 + cookie, 401 `{message}`, 429 after 5 failures per IP per 15 min |
| `POST /api/logout` | 204 |

### Remote

| Request | Answer |
|---|---|
| `GET /api/overview` | `{ machines: Machine[], sessions: SessionView[], notes: ProjectNotes[], usage: { machine_id, usage: PlanUsage[] }[], projects: MachineProjects[] }` |
| `POST /api/sessions/{id}/answer { choice }` | 202 `{ command_id }`; 409 `{message}` when not waiting or machine offline |
| `POST /api/sessions/{id}/message { text }` | 202 / 409 |
| `POST /api/sessions/{id}/stop` | 202 / 409 |
| `POST /api/sessions/{id}/hold` | 202 / 409 |
| `POST /api/sessions/{id}/unhold` | 202 / 409 |
| `POST /api/sessions/{id}/rename { title }` | 202 / 422 (blank or over 300 characters) / 409 |
| `POST /api/sessions/{id}/restart` | 202 / 409. Resumes a finished session in place, or stops a running one and resumes its conversation. |
| `POST /api/sessions/{id}/fork` | 202 / 409. A new session on a branch of this one's conversation; it arrives as `session.updated`. |
| `POST /api/sessions/{id}/remove` | 202 / 409. Removes it from Termlab (stopping it first if it runs); `session.removed` follows. |
| `POST /api/machines/{id}/sessions { request_id, folder_id, agent, permission, model?, message? }` | 202 / 422 (unknown project or agent) / 409 (offline). Audited. The result comes as `session.start_result`. `permission`: `ask_first`, `auto_edit` or `full_auto`. |
| `POST /api/machines/{id}/projects/move { folder_id, before }` | 202 / 404 / 409. Puts the project before `before` (null: last), in Termlab's sidebar too. |
| `POST /api/machines/{id}/screen { totp_code? }` | 202 `{ sid }`: a screen session (see "Screen sessions"). 428 `{message}` when an authenticator code is needed (none given in the last 10 minutes by this web session), 422 for a wrong code, 429 after 5 failures, 409 when the machine is offline, its Termlab can't share its screen, or sharing is off there. |

Each of these is written to the audit log before the command goes to the machine.

### Machines

| Request | Answer |
|---|---|
| `GET /api/machines` | `Machine[]` |
| `POST /api/pairing-codes` | `{ code: "K7QX-2MPD", expires_at }` (10 minutes, single use; a new code replaces the previous one) |
| `PATCH /api/machines/{id} { name }` | `Machine` |
| `DELETE /api/machines/{id}` | 204. Revokes its token and disconnects it. |
| `PUT /api/machines/{id}/notes { path, text }` | 202 / 404 (unknown project) / 409 (offline). The machine saves them and sends its notes back (`notes.updated`). Blank text removes them; up to 100,000 characters. |

### Webhooks

| Request | Answer |
|---|---|
| `GET /api/webhooks` | `{ endpoints: WebhookEndpoint[], events: { name, description }[] }` |
| `POST /api/webhooks { url, description?, events[], method?, headers?, auth? }` | `WebhookEndpoint` (422 `{message}` on a bad URL, header or auth) |
| `PATCH /api/webhooks/{id} { url?, description?, events?, enabled?, method?, headers?, auth? }` | `WebhookEndpoint`. Fields left out stay. |
| `DELETE /api/webhooks/{id}` | 204 |
| `POST /api/webhooks/{id}/secret` | `{ secret }` (shown on request only) |
| `POST /api/webhooks/{id}/roll` | `{ secret }` |
| `POST /api/webhooks/{id}/test` | 202 |
| `GET /api/webhooks/{id}/deliveries` | `WebhookDelivery[]` (newest 50) |
| `POST /api/deliveries/{id}/redeliver` | 202 |

Events: `session.needs_you`, `approval.requested`, `session.done`, `session.error`,
`session.started`, `machine.offline`, plus `webhook.test`.

Deliveries use the endpoint's method (`POST` unless set) with JSON
`{ id, event, created_at, program: "termlab", machine, project?, agent?, reason?, session?, approval? }`
and headers `X-Termlab-Event`, `X-Termlab-Delivery` (the event id) and
`X-Termlab-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. A `GET` has no
body (signed as an empty one). `headers` (up to 20) are added as given; `Host`,
`Content-Type`, `Content-Length`, `User-Agent`, `Connection`, `Transfer-Encoding` and
`X-Termlab-*` can't be set. `auth` is `{ type, name?, secret? }`: `bearer` sends
`Authorization: Bearer <secret>`, `basic` sends basic auth for `name`, `header` sends the
header `name` with the secret as its value. On PATCH, a blank secret keeps the saved one
when the type stays the same.
Private and loopback addresses are refused unless the server runs with
`--allow-private-webhooks`.

### Incoming webhooks

A secret URL that starts a session when it's called.

| Request | Answer |
|---|---|
| `GET /api/incoming` | `{ hooks: IncomingHook[], labels: { "<machine id>": { id, name, color }[] } }` |
| `POST /api/incoming { name, machine_id, folder_id, agent, permission?, model?, title?, message?, notify?, enabled?, project_template?, label_ids?, labels_template?, create_labels?, kind?, preset?, filter_template?, filter_values?, schedule?, timezone?, skip_busy? }` | 201 `IncomingHook`; 422 for an unknown computer, project or agent, or a schedule the server can't read. `folder_id` 0: no fixed project (needs `project_template`). `message` defaults to `{{body}}` for a webhook and is required for a schedule. `kind` defaults to `webhook`. |
| `PATCH /api/incoming/{id} { …the same, all optional }` | `IncomingHook`. Fields left out stay; `kind` can't change. |
| `DELETE /api/incoming/{id}` | 204 |
| `POST /api/incoming/{id}/url` | `{ url }` |
| `POST /api/incoming/{id}/roll` | `{ url }`: a new URL; the old one stops working. |
| `POST /api/machines/{id}/labels { name, color }` | `{ label, labels }`: a label made on that computer (Termlab keeps labels), or the one it has with that name in any capitals. `color`: red, orange, yellow, green, cyan, blue, purple, pink or gray; names up to 32 characters. 409 offline, 422 refused, 504 when the computer doesn't answer within 8 s (Termlab before 0.2.14). |
| `GET /api/incoming/{id}/calls` | `IncomingCall[]` (newest 50; 100 are kept). `no_answer`: still pending after 2 minutes. |
| `POST /api/incoming/{id}/run` | Schedules only: 202 `{ request_id }`, its session started now (`via: "manual"`); the next run stays. Errors as for a call to a webhook's URL. |
| `POST /api/schedules/preview { schedule, timezone }` | `{ next_runs }` (the next 5), or 422 saying what's wrong with it. |

The URL is `<public url>/api/hooks/<token>`. It takes `POST` from anyone holding it (no
cookie, no `X-Termlab-Request`; body up to 1 MB) and answers:

- 202 `{ request_id }`: sent to the computer; the call log shows whether it started.
- 200 `{ skipped: true, reason }`: the hook's filter says the call isn't for it (logged
  as `skipped`). GitHub and GitLab count this as delivered.
- 404 for an unknown URL, 403 when the hook is turned off, 422 when its project or agent
  is gone from the computer (or the request names no project that exists and there's no
  fallback), 409 when the computer is offline, 429 after 20 calls in a minute.

The hook's `message` (the first message) and `title` are templates. `{{body}}` is the raw
body; `{{body.a.b}}` a field of a JSON or form (`application/x-www-form-urlencoded`) body,
with `.0` for a list item (objects and lists come out as JSON); `{{query.x}}` a query
parameter; `{{headers.x}}` a request header. Missing values are empty; anything else in
braces stays as written. The machine gets `session.start` with `request_id` `hook-<uuid>`,
the filled-in `message` (up to 20,000 characters) and `title` (one line, up to 200; Termlab
0.2.14+, older versions name the session themselves). Each call is audited as
`session.start` with the caller's address.

With a `project_template`, the filled-in value picks the project: its full path, or its
name or folder name in any capitals; otherwise the fixed project is the fallback. The
`labels_template` gives label names, as a JSON list (`["bug", "api"]`, or objects with a
`name`) or separated by commas or lines; at most 20, each cut to 32 characters. Termlab
(0.2.14+) puts the hook's `label_ids` and the labels with those names on the new session,
and makes missing ones (grey) when `create_labels` is set; older versions ignore labels.

**Only when.** With a `filter_template`, a call starts a session only when the filled-in
template, trimmed, is one of `filter_values` (separated by commas or lines, in any
capitals). GitHub sends every event of a kind to one URL, so the web page's GitHub
templates filter on `{{headers.x-github-event}}/{{body.action}}/…`, for example
`issues/labeled/termlab`. Filtered calls don't count towards the rate limit.

### Schedules

A hook with `kind: "schedule"` has no URL: the server starts it at the times of its
`schedule`, standard five-field cron (minute, hour, day of the month, month, day of the week;
`*/n`, ranges, lists and names; `L`, `W` and `#` as well), in its `timezone`. Runs must be
at least 5 minutes apart. Its `message` and `title` are sent as written (no templates), to
its fixed project; `project_template`, `labels_template` and the filter are ignored.

The server checks every 10 seconds. A run that finds the computer offline waits for it for
up to 30 minutes, then is logged as `missed`; so is one the server wasn't running for.
Missed runs aren't made up: the schedule goes on from the next time after now, and a
schedule turned back on starts from now too. With `skip_busy`, a run is logged as `skipped`
while the newest session the schedule started is `running` or `needs_you`. Runs are
audited as `session.start` with no address, and appear in the call log with
`via: "schedule"`.

### Account

| Request | Answer |
|---|---|
| `POST /api/account/password { current_password, new_password, totp_code }` | 204; signs out every other session |
| `POST /api/account/totp/start` | `{ totp_secret, otpauth_url, qr_svg }` (a new secret, pending) |
| `POST /api/account/totp/finish { password, totp_code }` | 204 (switches to the pending secret) |
| `GET /api/account/sessions` | `{ id, user_agent, ip, created_at, last_seen_at, current }[]` |
| `DELETE /api/account/sessions/{id}` | 204 |
| `GET /api/audit?before={id}` | `{ entries: { id, action, detail, machine, session_title, ip, created_at }[], next: number \| null }` (50 per page) |

### Push notifications

| Request | Answer |
|---|---|
| `GET /api/push` | `{ public_key, subscriptions: { id, label, created_at, endpoint }[] }` (compare `endpoint` with this browser's subscription to find the current device) |
| `POST /api/push { endpoint, keys: { p256dh, auth }, label }` | 201 `{ id }` |
| `DELETE /api/push/{id}` | 204 |
| `POST /api/push/test` | 202 |

The server sends a push for `session.needs_you` and `session.error`, at most one per session
per minute, as JSON `{ title, body, url }` (url: `/remote?session=<id>`).

### Live updates: `GET /api/ws` (websocket, cookie auth)

Server → browser:
- `{ "type": "session.updated", "session": SessionView }`
- `{ "type": "session.removed", "id": "…" }`
- `{ "type": "machine.updated", "machine": Machine }`
- `{ "type": "notes.updated", "machine_id": 1, "notes": ProjectNotes[] }`: all of that machine's notes.
- `{ "type": "usage.updated", "machine_id": 1, "usage": PlanUsage[] }`
- `{ "type": "projects.updated", "machine_id": 1, "projects": […], "agents": […] }`
- `{ "type": "session.start_result", "machine_id": 1, "request_id": "…", "id": "…"|null, "error": "…"|null }`
- `{ "type": "output", "id": "…", "data": "<base64>", "snapshot": true|false, "cols": 120|null, "rows": 32|null }`.
  A snapshot resets the terminal: resize to `cols`×`rows` (when given), clear, then write.
- `{ "type": "upload.saved", "id": "…", "upload": "…", "paste": "…"|null, "error": "…"|null }`: the
  answer to `upload`, to every page watching the session; only the one that sent it pastes `paste`.
- `{ "type": "watch", "id": "…", "live": true|false }`. Whether the machine is streaming
  that terminal now.
- `{ "type": "system.updated", "machine_id": 1, "memoryTotal": n, "sample": SystemSample, "sessions": SessionShare[] | null }`:
  a machine's system monitor reading, every 2 s while some page shows it (Termlab 0.2.30+).
  `SystemSample` is `{ at, cpuPercent, memoryUsed, gpuPercent | null }` (percentages 0–100 of
  the whole computer); `SessionShare` is `{ id, cpuPercent, memory, processes }`, a session's
  agent and everything it started. `/api/overview` has `system: { machine_id, memoryTotal,
  history: SystemSample[], sessions }[]`, the last two minutes; kept in memory only.
- `{ "type": "updates.updated", "updates": Updates }`: the server found a newer release. `Updates`
  is `{ current, enabled, latest: { version, url, published_at, checked_at } | null, available,
  install: "docker" | "binary", arch }`; `/api/overview` has it as `updates`.
- `{ "type": "heartbeat" }` every 20 s. A page that heard one and then nothing for 50 s
  reconnects (and reloads `/api/overview`): its connection died without closing.

Browser → server:
- `{ "type": "watch", "id": "…", "on": true|false }`: open or close a terminal view.
- `{ "type": "input", "id": "…", "data": "<base64>" }`: keystrokes for a watched terminal,
  at most 64 KiB of base64 per message (longer ones are dropped: split a long paste).
- `{ "type": "upload", "id": "…", "upload": "<uuid>", "name": "shot.png", "seq": 0, "data": "<base64>", "last": bool }`:
  a file pasted or dropped into a watched terminal, in chunks of at most 512 KiB of base64,
  `seq` counting from 0 (0.2.35+).
- `{ "type": "resize", "id": "…", "cols": 100, "rows": 30 }`: give a watched session this view's
  size (20–500 × 5–300); `{ "type": "resize", "id": "…", "release": true }` hands it back.
- `{ "type": "monitor", "on": true|false }`: this page shows a system monitor now (and can be
  seen). Machines measure only while at least one page does.

## Screen sessions

Seeing and controlling a machine's screen (Termlab 0.2.11+: macOS; 0.2.13+: Windows and Linux too). The machine's owner
switches it on in Termlab (Settings › Remote access › Screen sharing); the server can't.

1. The browser calls `POST /api/machines/{id}/screen` with a code from the authenticator app
   (needed again 10 minutes after the last one). The server sends the machine
   `screen.open` with a new session id (`sid`, 32 hex characters, valid for a minute).
2. The machine starts `termlab-screen`, which connects to
   `GET /api/machine/screen/ws?sid=…` (bearer token); the browser connects to
   `GET /api/screen/ws?sid=…` (cookie, same origin). Whichever comes first waits up to 30 s
   for the other. If the machine refuses, the browser gets `{ "type": "error", "message" }`
   and the socket closes.
3. The server relays the two sockets: everything from the machine (binary ≤ 8 MB, text), and
   from the browser only text messages of the types below. It ends the session when either
   side closes or stays silent for 60 s (pings every 20 s), when the web session signs out,
   when the machine is removed, or when the machine switches sharing off. `screen.started`
   and `screen.ended` go to the audit log (`screen.denied` for a wrong code).

Machine → browser:
- binary video frames: `[1, flags, seq: u32, timestamp_us: u64, data]`, big-endian, where data
  is length-prefixed NAL units (H.264 or HEVC, as the last `config` says); `flags & 1`: key frame.
- `{ "type": "hello", "displays": { id, name, width, height, scale, primary }[], "display": id, "quality": "balanced", "input": bool, "os", "version" }`.
  `input` false: the computer won't take mouse and keyboard input (Accessibility not allowed).
  `os`: `macos`, `windows` or `linux` (the viewer labels keys and shortcuts by it). Windows
  and Linux encode H.264 only (the `hevc` sizes in `codecs` are ignored there) and treat
  `native` as `high`.
- `{ "type": "config", "codec": "avc1.640034" | "hvc1.1.6.H153.B0" | "hvc1.4.10.H153.BE.8", "description": "<base64 avcC or hvcC>", "width", "height", "display" }`:
  (re)configure the decoder; a key frame follows. `hvc1.4…` is HEVC 4:4:4 (full colour detail).
- `{ "type": "cursor.shape", "id", "width", "height", "hot_x", "hot_y", "scale", "rgba": "<base64>" }`:
  a pointer picture (straight RGBA, `width`×`height` pixels, clicking at `hot_x`,`hot_y`;
  `scale` picture pixels per display point), sent once per shape and session.
- `{ "type": "cursor", "x", "y", "visible": bool, "id" }`: the pointer moved or changed shape
  (`id`: a `cursor.shape`, 0 for none). x and y across the shown display, outside 0..1 when
  it's on another display. Only after the browser said it draws the pointer (`codecs`), and
  only where the machine can read it apart (macOS, Windows, X11; Wayland draws it into the
  picture).
- `{ "type": "status", "state": "confirming" }`: waiting for someone at the computer to allow it.
- `{ "type": "display", "display": id }`, `{ "type": "quality", "quality": "low" | "balanced" | "high" | "native" }`
  (`high`: up to 4K at 60 fps; `native`: the display's full pixel size, beyond 4K in HEVC only)
- `{ "type": "clipboard", "text" }`, `{ "type": "clipboard.saved", "ok": bool }`
- `{ "type": "error", "message" }`: why the session ends.

Browser → machine:
- `{ "type": "ack", "seq" }` for every decoded (or skipped) frame. The machine keeps at most
  6 frames unacknowledged and skips captures meanwhile, so a slow link gets fewer frames, not
  more delay. Once the screen is still, it re-encodes the last picture (as ordinary delta
  frames) until it is sharp.
- `{ "type": "keyframe" }`: the decoder was reset; send a key frame.
- `{ "type": "codecs", "hevc": width, "hevc444": width, "cursor": true }`: right after the
  hello, the widest HEVC picture the browser decodes (0: none), the same for HEVC 4:4:4, and
  whether it draws the pointer itself (then the machine leaves it out of the video and sends
  `cursor` messages). With HEVC the machine encodes HEVC (sharper for the same bits),
  otherwise H.264; Sharp and Native use 4:4:4 where both sides can (macOS on Apple silicon).
  Sent again with lower values if a format fails in the decoder (4:4:4, then HEVC).
- `{ "type": "display", "id" }`, `{ "type": "quality", "quality" }`
- `{ "type": "pointer", "x": 0..1, "y": 0..1, "action": "move" | "down" | "up", "button": 0 | 1 | 2, "clicks": n }`
  (x and y across the shown display; buttons as `MouseEvent.button`).
- `{ "type": "wheel", "dx", "dy" }` in pixels (positive y scrolls down).
- `{ "type": "key", "code": "KeyA", "down": bool, "repeat": bool }` with `KeyboardEvent.code`.
- `{ "type": "text", "text" }`: typed text (phone keyboards), up to 10,000 characters.
- `{ "type": "release" }`: let go of every key and button held.
- `{ "type": "clipboard.set", "text" }` (up to 1 MB), `{ "type": "clipboard.get" }`.

## Machine API (termlabd)

### Schedules and incoming webhooks: `/api/machine/triggers` (bearer token)

Termlab's Settings › Schedules & webhooks manages the hooks that start sessions on that
computer with its own token (termlabd makes the calls for the app). They are the same as
the owner's `/api/incoming` calls and answer the same, but a computer only sees, changes,
runs and deletes its own hooks (404 for any other), and whatever it creates or changes
starts sessions on itself, whatever `machine_id` it sends. Changes are audited with the
computer's name.

| Request | Same as |
|---|---|
| `GET /api/machine/triggers` | `GET /api/incoming`, its own only |
| `POST /api/machine/triggers` | `POST /api/incoming` |
| `PATCH`, `DELETE /api/machine/triggers/{id}` | `/api/incoming/{id}` |
| `POST /api/machine/triggers/{id}/url`, `…/roll`, `…/run`; `GET …/calls` | the same under `/api/incoming/{id}` |
| `POST /api/machine/schedules/preview` | `POST /api/schedules/preview` |

A server before 0.2.31 answers these with 404.

### Pairing

`POST /api/pair { code, name, os, version }` → 201 `{ machine_id, token, server_name }`.
422 `{message}` for a wrong or expired code. The token is sent as
`Authorization: Bearer <token>` from then on. The server stores only its SHA-256.

`DELETE /api/machine` (bearer token) → 204: the computer unpairs itself.

### `GET /api/machine/ws` (websocket, bearer token)

Machine → server:
- `{ "type": "hello", "protocol": 2, "version": "0.2.7", "os": "macOS 15 · Apple Silicon", "screen": { "supported": bool, "enabled": bool } }` (first message; `screen` since 0.2.11)
- `{ "type": "screen.state", "screen": { "supported": bool, "enabled": bool } }`: sharing was switched on or off.
- `{ "type": "screen.refused", "sid": "…", "error": "…" }`: a screen session couldn't start.
- `{ "type": "snapshot", "sessions": SessionView[] }`: replaces the machine's sessions.
  The fields `machine_id`, `machine`, `status_changed_at` and `updated_at` are filled in by
  the server and may be omitted.
- `{ "type": "session", "session": SessionView }`: upsert one session
- `{ "type": "removed", "id": "…" }`
- `{ "type": "notes", "notes": { path, text, updated_at }[] }`: every project's notes, after
  connecting and whenever they change; replaces what the server had. (Termlab 0.2.9+.)
- `{ "type": "usage", "usage": PlanUsage[] }`: plan usage, after connecting and when it changes.
- `{ "type": "system", "memoryTotal": n, "sample": SystemSample, "sessions": SessionShare[] }`:
  every 2 s after `system.watch` on, until it's off (0.2.30+).
- `{ "type": "projects", "projects": […], "agents": […] }`: the project folders in sidebar order
  and the installed agents, after connecting and when folders change.
- `{ "type": "labels", "labels": { id, name, color }[] }`: the session labels made in the app,
  after connecting and when they change. (Termlab 0.2.14+.)
- `{ "type": "label.created", "request_id": "…", "label": { id, name, color }, "labels": […] }`
  or `{ …, "error": "…" }`: the answer to `label.create`.
- `{ "type": "started", "request_id": "…", "id": "…" }` / `{ "type": "start_failed", "request_id": "…", "error": "…" }`
- `{ "type": "output", "id": "…", "data": "<base64>", "snapshot": bool, "cols": n|null, "rows": n|null }`
- `{ "type": "upload.saved", "id": "…", "upload": "…", "paste": "…" }` or `{ …, "error": "…" }`: an
  `upload` is complete (`paste` is its path, quoted for the computer's shell) or failed. (0.2.35+)

Server → machine:
- `{ "type": "command", "id": "<uuid>", "command": "answer" | "message" | "stop" | "hold" | "unhold" | "rename" | "restart" | "fork" | "remove", "session_id": "…", "data": { "choice"?: ApprovalChoice, "text"?: string, "title"?: string } }`.
  `rename`, `restart`, `fork` and `remove` need Termlab 0.2.30+ (sessions that carry `live`).
- `{ "type": "watch", "id": "…", "on": bool }`: start streaming (snapshot first) or stop.
- `{ "type": "system.watch", "on": bool }`: a page shows the system monitor (sent on connect
  too), or none does any more. While on, Termlab 0.2.30+ sends `system` every 2 s.
- `{ "type": "input", "id": "…", "data": "<base64>" }`: keystrokes from a viewer.
- `{ "type": "upload", "id": "…", "upload": "…", "name": "…", "seq": n, "data": "<base64>", "last": bool }`:
  a chunk of a file a viewer pasted. Termlab 0.2.35+ saves it (25 MB at most, kept for 3 days)
  and answers with `upload.saved`; older ones ignore it.
- `{ "type": "resize", "id": "…", "cols": n, "rows": n }` / `{ …, "release": true }`: a viewer's
  size for the pty. Termlab gives the app's size back on release, when the last viewer stops
  watching, or when the connection drops, unless the app resized it meanwhile. (0.2.9+)
- `{ "type": "session.start", "request_id": "…", "folder_id": 1, "agent": "claude", "permission": "ask_first", "model": null, "message": null, "notify": true, "title": null }`:
  a new session (never resume or fork), in a folder Termlab knows. From incoming webhooks
  (Termlab 0.2.14+): `title` names it instead of Termlab's own title; `labels` (ids),
  `label_names` and `create_labels` put labels on it.
- `{ "type": "project.move", "folder_id": 2, "before": 1 }`: reorder (`before` null: last).
- `{ "type": "label.create", "request_id": "…", "name": "…", "color": "green" }`: make a session
  label (from an incoming webhook's form); answered with `label.created`. (Termlab 0.2.14+.)
- `{ "type": "notes.save", "path": "…", "text": "…" }`: notes edited in the browser, for a
  project folder Termlab knows; it answers with `notes`.
- `{ "type": "screen.open", "sid": "…", "viewer": "Safari on iPhone at 203.0.113.5" }`: start
  `termlab-screen` for a screen session (if sharing is on), or answer `screen.refused`.
- `{ "type": "bye", "reason": "…" }`: the token was revoked; forget it.

A machine is online while its websocket is open. Both sides ping every 20 s, and each drops
the connection when it has heard nothing (no message, not even a pong) for 50 s: a computer
that falls asleep doesn't close its socket. If it stays disconnected for 90 s,
`machine.offline` fires, once per outage: it fires again only after the machine has stayed
connected for 5 minutes (a sleeping computer reconnects for a minute at each maintenance
wake). A closed connection answered with 401 means the token was revoked: the machine
unpairs itself.

While it's paired, Termlab 0.2.20+ keeps the computer from falling asleep when idle (Settings
› Remote access › Keep this computer awake, on by default; a Mac only while on AC power).
