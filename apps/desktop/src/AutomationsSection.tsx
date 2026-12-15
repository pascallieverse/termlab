// Settings › Schedules & webhooks: the linked Termlab server's schedules and incoming webhooks
// that start sessions on this computer. They live on the server (it has the clock and the
// public URL), so this works only while the computer is linked; the background service makes
// the calls with the computer's own token, and the server keeps a computer to its own.
// The web page's version is apps/server-web/src/pages/IncomingWebhooks.tsx; both use the
// presets and schedule wording in apps/server-web/src/shared.

import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { PRESETS, preset as findPreset, type HookPreset } from "../../server-web/src/shared/hook-presets";
import {
  DAYS,
  browserTimeZone,
  daysField,
  describeSchedule,
  formatRun,
  pad,
  parseCron,
  timeUntil,
  timeZones,
  type Mode,
} from "../../server-web/src/shared/schedules";
import { PERMISSIONS, effectivePermission, relativeTime } from "./agents";
import { api, errorText, type PermissionPreset, type RemoteStatus } from "./api";
import { labelHex } from "./sessionLabels";
import { useStore } from "./store";
import { Icon } from "./ui";

type GroupProps = { title: string; note?: ReactNode; children: ReactNode };
type RowProps = { title: ReactNode; desc?: ReactNode; labelId?: string; children?: ReactNode };

type Kind = "webhook" | "schedule";

/** A schedule or incoming webhook as the server answers it (see docs/server-protocol.md). */
interface Trigger {
  id: number;
  name: string;
  kind: Kind;
  folder_id: number | null;
  project: string | null;
  project_missing: boolean;
  project_template: string;
  label_ids: number[];
  labels_template: string;
  create_labels: boolean;
  agent: string;
  permission: PermissionPreset;
  model: string | null;
  title: string;
  message: string;
  notify: boolean;
  enabled: boolean;
  last_call_at: string | null;
  url_hint: string | null;
  preset: string;
  filter_template: string;
  filter_values: string;
  schedule: string;
  timezone: string;
  skip_busy: boolean;
  next_run_at: string | null;
  next_runs: string[];
}

interface Call {
  id: number;
  ip: string | null;
  status: "pending" | "started" | "failed" | "offline" | "disabled" | "no_answer" | "skipped" | "missed";
  via: "url" | "schedule" | "manual";
  session_id: string | null;
  error: string | null;
  created_at: string;
}

const CALL: Record<Call["status"], { label: string; dot: string }> = {
  started: { label: "Started", dot: " ok" },
  pending: { label: "Starting", dot: "" },
  failed: { label: "Failed", dot: " bad" },
  offline: { label: "Offline", dot: " bad" },
  disabled: { label: "Turned off", dot: "" },
  no_answer: { label: "No answer", dot: " bad" },
  skipped: { label: "Skipped", dot: "" },
  missed: { label: "Missed", dot: " bad" },
};

/** The server said no: its status and message. */
class ServerError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Calls the linked server for this computer; throws a ServerError with words for the person. */
async function server<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  const r = await api.remoteCall(method, path, body);
  if (r.status >= 200 && r.status < 300) return r.body as T;
  const said = (r.body as { message?: string } | null)?.message;
  const message =
    r.status === 401 ? "Your server doesn't know this computer any more. Link it again under Remote access."
    : r.status === 404 && path === "/api/machine/triggers" ? "Your Termlab server is too old for this. Update it to 0.2.31 or later."
    : (said ?? `The server answered ${r.status}.`);
  throw new ServerError(r.status, message);
}

/** Words for a failure: a call an older background service doesn't know asks for its restart. */
function failure(e: unknown): string {
  const text = e instanceof Error ? e.message : errorText(e);
  return /unknown variant/i.test(text)
    ? "The background service is older than this app. Restart it (the button in the header) and try again."
    : text;
}

export function AutomationsSection({
  Group,
  Row,
  onLink,
}: {
  Group: (p: GroupProps) => ReactNode;
  Row: (p: RowProps) => ReactNode;
  /** Opens Settings › Remote access. */
  onLink(): void;
}) {
  const store = useStore();
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [hooks, setHooks] = useState<Trigger[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<{ kind: Kind; hook: Trigger | null } | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const linked = status !== null && status.state !== "unpaired";

  useEffect(() => {
    api.remoteStatus().then(setStatus, (e) => setError(failure(e)));
  }, []);

  const load = useCallback(async () => {
    try {
      const data = await server<{ hooks: Trigger[] }>("GET", "/api/machine/triggers");
      setHooks(data.hooks);
      setError(null);
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    if (!linked) return;
    void load();
    // Next runs and last calls move on by themselves.
    const timer = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(timer);
  }, [linked, load]);

  if (!status) {
    return (
      <Group title="Schedules & webhooks">
        <Row title={error ? "Not available" : "Loading…"} desc={error ?? "Asking the background service."} />
      </Group>
    );
  }

  if (!linked) {
    return (
      <Group
        title="Schedules & webhooks"
        note="Schedules and webhook URLs run on your own Termlab server, so they keep working while Termlab is closed and from anywhere on the internet."
      >
        <Row title="Link this computer first" desc="Schedules and incoming webhooks need your Termlab server: it keeps the clock and the URL.">
          <button className="btn small primary" onClick={onLink}>
            Remote access…
          </button>
        </Row>
      </Group>
    );
  }

  if (form) {
    return (
      <TriggerForm
        kind={form.kind}
        initial={form.hook}
        onCancel={() => setForm(null)}
        onSaved={async (saved) => {
          setForm(null);
          await load();
          setOpen(saved.id);
        }}
      />
    );
  }

  const folderName = (h: Trigger) =>
    h.project_template ? "the project the request names" : (store.folders.find((f) => f.id === h.folder_id)?.name ?? h.project ?? "?");
  const agentName = (a: string) => store.agents?.find((x) => x.agent === a)?.name ?? a;
  const schedules = (hooks ?? []).filter((h) => h.kind === "schedule");
  const webhooks = (hooks ?? []).filter((h) => h.kind !== "schedule");

  async function toggle(h: Trigger, enabled: boolean) {
    try {
      await server("PATCH", `/api/machine/triggers/${h.id}`, { enabled });
      await load();
    } catch (e) {
      setError(failure(e));
    }
  }

  const list = (kind: Kind, items: Trigger[]) => (
    <>
      {hooks === null && !error && <Row title="Loading…" desc="Asking your server." />}
      {hooks !== null && items.length === 0 && (
        <Row
          title={kind === "schedule" ? "No schedules yet" : "No incoming webhooks yet"}
          desc={
            kind === "schedule"
              ? "Start a session at set times: a nightly dependency update, a summary every Monday."
              : "A URL that starts a session when GitHub, CI or another service calls it."
          }
        />
      )}
      {items.map((h) => (
        <TriggerRow
          key={h.id}
          hook={h}
          open={open === h.id}
          onOpen={() => setOpen(open === h.id ? null : h.id)}
          desc={
            <>
              {kind === "schedule" ? describeSchedule(h.schedule) : (h.url_hint ?? "")} · {agentName(h.agent)} in {folderName(h)}
              {kind === "schedule"
                ? h.next_run_at
                  ? ` · next ${timeUntil(h.next_run_at)}`
                  : " · off"
                : h.last_call_at
                  ? ` · called ${relativeTime(Date.parse(h.last_call_at))}`
                  : ""}
            </>
          }
          onToggle={(on) => void toggle(h, on)}
          onEdit={() => setForm({ kind, hook: h })}
          onChanged={load}
          onError={setError}
        />
      ))}
      <div className="settings-row">
        <button className="btn small" onClick={() => setForm({ kind, hook: null })}>
          <Icon name="plus" size={13} /> {kind === "schedule" ? "Add schedule" : "Add incoming webhook"}
        </button>
      </div>
    </>
  );

  return (
    <>
      {error && (
        <p className="error-text small" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      <Group
        title="Schedules"
        note="Your server starts these at their times, also while Termlab is closed. A run waits up to 30 minutes for this computer when it's asleep or offline."
      >
        {list("schedule", schedules)}
      </Group>
      <Group
        title="Incoming webhooks"
        note={
          <>
            Each URL starts a session here when it's called. Anyone with the URL can call it, so keep it secret. The same
            ones show on your server under Settings › Webhooks.
          </>
        }
      >
        {list("webhook", webhooks)}
      </Group>
    </>
  );
}

function TriggerRow({
  hook,
  open,
  desc,
  onOpen,
  onToggle,
  onEdit,
  onChanged,
  onError,
}: {
  hook: Trigger;
  open: boolean;
  desc: ReactNode;
  onOpen(): void;
  onToggle(on: boolean): void;
  onEdit(): void;
  onChanged(): Promise<void>;
  onError(e: string | null): void;
}) {
  const store = useStore();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [calls, setCalls] = useState<Call[] | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const scheduled = hook.kind === "schedule";
  const base = `/api/machine/triggers/${hook.id}`;

  const loadCalls = useCallback(async () => {
    try {
      setCalls(await server<Call[]>("GET", `${base}/calls`));
    } catch {
      setCalls([]);
    }
  }, [base]);

  useEffect(() => {
    if (open) void loadCalls();
  }, [open, loadCalls]);

  // A note says what just happened, then goes.
  useEffect(() => {
    if (!note) return;
    const t = window.setTimeout(() => setNote(null), 4000);
    return () => window.clearTimeout(t);
  }, [note]);

  async function act<T>(what: () => Promise<T>): Promise<T | null> {
    setBusy(true);
    onError(null);
    try {
      return await what();
    } catch (e) {
      onError(failure(e));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function copyUrl(path: "url" | "roll") {
    const got = await act(() => server<{ url: string }>("POST", `${base}/${path}`));
    if (!got) return;
    setUrl(got.url);
    try {
      await navigator.clipboard.writeText(got.url);
      setNote(path === "roll" ? "New URL copied. The old one stopped working." : "URL copied.");
    } catch {
      setNote("Select the URL and copy it.");
    }
    if (path === "roll") await onChanged();
  }

  async function runNow() {
    const ok = await act(() => server("POST", `${base}/run`));
    if (ok === null) return;
    setNote("Starting a session…");
    window.setTimeout(() => void loadCalls(), 1500);
  }

  const setup = findPreset(hook.preset)?.setup;

  return (
    <div className="auto-item">
      <div className="settings-row">
        <button type="button" className="auto-item-head" aria-expanded={open} onClick={onOpen}>
          <span className={`auto-caret${open ? " open" : ""}`} aria-hidden="true">
            <Icon name="chevron" size={12} />
          </span>
          <span className="settings-row-text">
            <span className="settings-row-title">
              {hook.name}
              {hook.project_missing && <span className="auto-tag bad">Project missing</span>}
            </span>
            <span className="muted small">{desc}</span>
          </span>
        </button>
        <div className="settings-row-control auto-actions">
          {scheduled && (
            <button className="btn small" disabled={busy} onClick={() => void runNow()}>
              Run now
            </button>
          )}
          {!scheduled && (
            <button className="btn small" disabled={busy} onClick={() => void copyUrl("url")}>
              Copy URL
            </button>
          )}
          <button className="btn small" onClick={onEdit}>
            Edit
          </button>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            aria-label={`${hook.name}: ${hook.enabled ? "on" : "off"}`}
            title={hook.enabled ? "On" : "Off"}
            checked={hook.enabled}
            onChange={(e) => onToggle(e.target.checked)}
          />
        </div>
      </div>
      {note && (
        <p className="muted small auto-note" role="status">
          {note}
        </p>
      )}
      {open && (
        <div className="auto-details">
          {scheduled ? (
            <p className="muted small">
              {hook.enabled && hook.next_runs.length > 0
                ? `Next: ${hook.next_runs.map((r) => formatRun(r, hook.timezone)).join(" · ")} (${hook.timezone.replaceAll("_", " ")})`
                : "Turned off: it doesn't run until you turn it back on."}
            </p>
          ) : (
            <>
              {url && <code className="auto-url">{url}</code>}
              {setup && (
                <ol className="auto-steps">
                  {setup.map((step) => (
                    <li key={step.text}>
                      {step.text}
                      {step.code && <pre className="auto-code">{step.code}</pre>}
                    </li>
                  ))}
                </ol>
              )}
              {hook.filter_template && (
                <p className="muted small">
                  Only when <code>{hook.filter_template}</code> is <code>{hook.filter_values}</code>; other calls are skipped.
                </p>
              )}
            </>
          )}
          <div className="auto-calls">
            <span className="label">{scheduled ? "Recent runs" : "Recent calls"}</span>
            {calls === null ? (
              <span className="muted small">Loading…</span>
            ) : calls.length === 0 ? (
              <span className="muted small">None yet.</span>
            ) : (
              calls.slice(0, 8).map((c) => (
                <div key={c.id} className="auto-call">
                  <span className="settings-status small">
                    <span className={`dot${CALL[c.status].dot}`} aria-hidden="true" />
                    {CALL[c.status].label}
                  </span>
                  <span className="muted small">
                    {c.via === "schedule" ? "On schedule" : c.via === "manual" ? "Run now" : (c.ip ?? "")} ·{" "}
                    {relativeTime(Date.parse(c.created_at))}
                    {c.error ? ` · ${c.error}` : ""}
                  </span>
                  {c.session_id && store.sessions.some((s) => s.id === c.session_id) && (
                    <button
                      className="link-btn small"
                      onClick={() => {
                        store.select(c.session_id);
                        store.setSettingsOpen(false);
                      }}
                    >
                      Open session
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
          <div className="auto-foot">
            {!scheduled && (
              <button className="btn small" disabled={busy} onClick={() => void copyUrl("roll")}>
                Make a new URL
              </button>
            )}
            {confirm ? (
              <>
                <span className="small">Delete “{hook.name}”{scheduled ? "" : "? Its URL stops working"}.</span>
                <button
                  className="btn small danger"
                  disabled={busy}
                  onClick={async () => {
                    if ((await act(() => server("DELETE", base))) !== null) await onChanged();
                  }}
                >
                  Delete
                </button>
                <button className="btn small" onClick={() => setConfirm(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <button className="btn small" onClick={() => setConfirm(true)}>
                Delete…
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ---- the form ----

function TriggerForm({
  kind,
  initial,
  onCancel,
  onSaved,
}: {
  kind: Kind;
  initial: Trigger | null;
  onCancel(): void;
  onSaved(t: Trigger): Promise<void>;
}) {
  const store = useStore();
  const scheduled = kind === "schedule";
  // The message is the session's first message: only agents that take one.
  const agents = (store.agents ?? []).filter((a) => a.installed && a.initialPrompt !== false);
  const [presetId, setPresetId] = useState(initial?.preset ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [fromRequest, setFromRequest] = useState(!!initial?.project_template);
  const [projectTemplate, setProjectTemplate] = useState(initial?.project_template || "{{body.project}}");
  const [folderId, setFolderId] = useState<number>(initial ? (initial.folder_id ?? 0) : (store.folders[0]?.id ?? 0));
  const [agent, setAgent] = useState(initial?.agent ?? agents.find((a) => a.agent !== "shell")?.agent ?? agents[0]?.agent ?? "");
  const info = agents.find((a) => a.agent === agent);
  const [permission, setPermission] = useState<PermissionPreset>(initial?.permission ?? "ask_first");
  const [model, setModel] = useState(initial?.model ?? "");
  const [labelIds, setLabelIds] = useState<number[]>(initial?.label_ids ?? []);
  const [labelsTemplate, setLabelsTemplate] = useState(initial?.labels_template ?? "");
  const [createLabels, setCreateLabels] = useState(initial?.create_labels ?? false);
  const [message, setMessage] = useState(initial?.message ?? (scheduled ? "" : "{{body}}"));
  const [title, setTitle] = useState(initial?.title ?? "");
  const [notify, setNotify] = useState(initial?.notify ?? true);
  const [filterTemplate, setFilterTemplate] = useState(initial?.filter_template ?? "");
  const [filterValues, setFilterValues] = useState(initial?.filter_values ?? "");
  const [schedule, setSchedule] = useState(initial?.schedule || "0 9 * * 1-5");
  const [timezone, setTimezone] = useState(initial?.timezone || browserTimeZone());
  const [skipBusy, setSkipBusy] = useState(initial?.skip_busy ?? true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const perm = effectivePermission(permission, info?.permissions);
  const shell = agent === "shell";

  function applyPreset(p: HookPreset | undefined) {
    const before = findPreset(presetId);
    setPresetId(p?.id ?? "");
    if (!p) return;
    if (!name.trim() || name === before?.name) setName(p.name);
    setFromRequest(!!p.projectTemplate);
    if (p.projectTemplate) {
      setProjectTemplate(p.projectTemplate);
      // A repository whose name matches no project is refused, not sent somewhere else.
      setFolderId(0);
    } else if (!folderId) {
      setFolderId(store.folders[0]?.id ?? 0);
    }
    setTitle(p.title);
    setMessage(p.message);
    setLabelsTemplate(p.labelsTemplate ?? "");
    setFilterTemplate(p.filterTemplate ?? "");
    setFilterValues(p.filterValues ?? "");
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const request = fromRequest && !scheduled;
    if (!agent || (!request && !folderId) || (request && !projectTemplate.trim())) {
      setError(request ? "Say where the project comes from, like {{body.project}}." : "Pick a project and an agent.");
      return;
    }
    setBusy(true);
    setError(null);
    const body = {
      name: name.trim(),
      folder_id: folderId,
      project_template: request ? projectTemplate.trim() : "",
      label_ids: labelIds.filter((id) => store.labels.some((l) => l.id === id)),
      labels_template: scheduled ? "" : labelsTemplate.trim(),
      create_labels: createLabels && !scheduled,
      agent,
      permission: perm,
      model: info?.modelFlag ? model.trim() : "",
      title: title.trim(),
      message,
      notify: notify && !shell,
      preset: presetId,
      ...(scheduled
        ? { schedule, timezone, skip_busy: skipBusy }
        : { filter_template: filterTemplate.trim(), filter_values: filterTemplate.trim() ? filterValues.trim() : "" }),
      ...(initial ? {} : { kind }),
    };
    try {
      const saved = initial
        ? await server<Trigger>("PATCH", `/api/machine/triggers/${initial.id}`, body)
        : await server<Trigger>("POST", "/api/machine/triggers", body);
      await onSaved(saved);
    } catch (err) {
      setError(failure(err));
      setBusy(false);
    }
  }

  return (
    <section className="settings-group">
      <h3 className="section-heading">
        {initial ? `Edit ${initial.name}` : scheduled ? "New schedule" : "New incoming webhook"}
      </h3>
      <form className="settings-card settings-block auto-form" onSubmit={submit}>
        {!scheduled && !initial && (
          <fieldset className="field">
            <legend className="label">Start from</legend>
            <div className="auto-presets">
              {[undefined, ...PRESETS].map((p) => (
                <button
                  key={p?.id ?? "blank"}
                  type="button"
                  aria-pressed={(p?.id ?? "") === presetId}
                  className={`auto-preset${(p?.id ?? "") === presetId ? " on" : ""}`}
                  onClick={() => applyPreset(p)}
                >
                  <span className="auto-preset-title">{p?.label ?? "Blank"}</span>
                  <span className="muted small">{p?.desc ?? "Fill in the templates yourself, for a form, a shortcut or any other service."}</span>
                </button>
              ))}
            </div>
          </fieldset>
        )}

        <div className="two-col">
          <label className="field">
            <span className="label">Name</span>
            <input
              className="input"
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={scheduled ? "Nightly dependency update" : "Fix GitHub issues"}
            />
          </label>
          <label className="field">
            <span className="label">Agent</span>
            <select
              className="select"
              value={agent}
              onChange={(e) => {
                setAgent(e.target.value);
                setModel("");
              }}
            >
              {agents.map((a) => (
                <option key={a.agent} value={a.agent}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {scheduled && <SchedulePicker schedule={schedule} timezone={timezone} onChange={(s, tz) => (setSchedule(s), setTimezone(tz))} />}

        <fieldset className="field">
          <legend className="label">Project</legend>
          {!scheduled && (
            <div role="radiogroup" aria-label="Where the project comes from" className="segmented dark auto-seg">
              <button type="button" role="radio" aria-checked={!fromRequest} className={!fromRequest ? "on" : ""} onClick={() => setFromRequest(false)}>
                One project
              </button>
              <button type="button" role="radio" aria-checked={fromRequest} className={fromRequest ? "on" : ""} onClick={() => setFromRequest(true)}>
                From the request
              </button>
            </div>
          )}
          {fromRequest && !scheduled ? (
            <div className="two-col">
              <input
                className="input mono"
                aria-label="Project name from the request"
                value={projectTemplate}
                onChange={(e) => setProjectTemplate(e.target.value)}
                placeholder="{{body.repository.name}}"
                spellCheck={false}
              />
              <select className="select" aria-label="When no project matches" value={folderId} onChange={(e) => setFolderId(Number(e.target.value))}>
                <option value={0}>No match: refuse the call</option>
                {store.folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    No match: use {f.name}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <select className="select" aria-label="Project" value={folderId} onChange={(e) => setFolderId(Number(e.target.value))}>
              {!folderId && <option value={0}>Pick a project</option>}
              {store.folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          )}
          {fromRequest && !scheduled && (
            <span className="muted small">Matched to a project's name or folder name (any capitals) or its full path.</span>
          )}
        </fieldset>

        <div className="two-col">
          <fieldset className="field">
            <legend className="label">Permissions</legend>
            <div role="radiogroup" aria-label="Permissions" className="segmented dark auto-seg">
              {PERMISSIONS.filter((p) => !info || info.permissions.includes(p.key)).map((p) => (
                <button key={p.key} type="button" role="radio" aria-checked={perm === p.key} className={perm === p.key ? "on" : ""} onClick={() => setPermission(p.key)}>
                  {p.label}
                </button>
              ))}
            </div>
            <span className={`small ${perm === "full_auto" ? "error-text" : "muted"}`}>
              {perm === "full_auto"
                ? scheduled
                  ? "No prompts: the agent edits and runs commands on its own, with nobody watching."
                  : "No prompts. Anyone with the URL can then run commands on this computer through the agent."
                : PERMISSIONS.find((p) => p.key === perm)?.desc}
            </span>
          </fieldset>
          {info?.modelFlag && !shell && (
            <label className="field">
              <span className="label">Model</span>
              <input className="input mono" list="auto-models" value={model} onChange={(e) => setModel(e.target.value)} placeholder="Default" spellCheck={false} />
              <datalist id="auto-models">
                {info.modelSuggestions.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </label>
          )}
        </div>

        {!scheduled && (
          <fieldset className="field">
            <legend className="label">Only when (optional)</legend>
            <div className="two-col">
              <input
                className="input mono"
                aria-label="Filter, filled in from the request"
                value={filterTemplate}
                onChange={(e) => setFilterTemplate(e.target.value)}
                placeholder="{{headers.x-github-event}}/{{body.action}}"
                spellCheck={false}
              />
              <input
                className="input mono"
                aria-label="Values that start a session"
                value={filterValues}
                disabled={!filterTemplate.trim()}
                onChange={(e) => setFilterValues(e.target.value)}
                placeholder="issues/opened, issues/reopened"
                spellCheck={false}
              />
            </div>
            <span className="muted small">
              Left: filled in from each call. Right: the values that start a session, separated by commas. Other calls are skipped. Blank: every call starts one.
            </span>
          </fieldset>
        )}

        <label className="field">
          <span className="label">{shell ? "Command" : scheduled ? "What the agent should do" : "First message"}</span>
          <textarea
            className="textarea mono"
            rows={scheduled ? 3 : 5}
            required={scheduled}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={
              scheduled ? "Update the dependencies, run the tests, and open a pull request if they pass." : "Fix this issue: {{body.issue.title}}\n\n{{body.issue.body}}"
            }
          />
          <span className="muted small">
            {scheduled ? (
              "Sent as written each time it runs."
            ) : (
              <>
                Filled from the request: <code>{"{{body}}"}</code> the whole body, <code>{"{{body.issue.title}}"}</code> a JSON or form field,{" "}
                <code>{"{{query.name}}"}</code> and <code>{"{{headers.name}}"}</code>.
              </>
            )}
          </span>
        </label>
        <label className="field">
          <span className="label">Session title (optional)</span>
          <input
            className="input mono"
            maxLength={500}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={scheduled ? "Dependency update" : "#{{body.issue.number}} {{body.issue.title}}"}
          />
        </label>

        <fieldset className="field">
          <legend className="label">Labels (optional)</legend>
          {store.labels.length === 0 ? (
            <span className="muted small">No labels yet: right-click a session and choose Labels… to make some.</span>
          ) : (
            <div className="chips">
              {store.labels.map((l) => {
                const on = labelIds.includes(l.id);
                return (
                  <button
                    key={l.id}
                    type="button"
                    aria-pressed={on}
                    className={`chip${on ? " on" : ""}`}
                    onClick={() => setLabelIds((ids) => (on ? ids.filter((x) => x !== l.id) : [...ids, l.id]))}
                  >
                    <span className="auto-label-dot" style={{ background: labelHex(l.color) }} aria-hidden="true" />
                    {l.name}
                  </button>
                );
              })}
            </div>
          )}
          {!scheduled && (
            <>
              <input
                className="input mono"
                aria-label="Labels from the request"
                value={labelsTemplate}
                onChange={(e) => setLabelsTemplate(e.target.value)}
                placeholder="Labels from the request, like {{body.labels}}"
                spellCheck={false}
              />
              {labelsTemplate.trim() && (
                <label className="check small">
                  <input type="checkbox" checked={createLabels} onChange={(e) => setCreateLabels(e.target.checked)} />
                  Make labels that don't exist yet (grey)
                </label>
              )}
            </>
          )}
        </fieldset>

        {!shell && (
          <label className="check small">
            <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
            Notify me when the session needs input
          </label>
        )}
        {scheduled && (
          <label className="check small">
            <input type="checkbox" checked={skipBusy} onChange={(e) => setSkipBusy(e.target.checked)} />
            Skip a run while the last session it started is still running or waiting for you
          </label>
        )}

        {error && (
          <p className="error-text small" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}
        <div className="auto-form-foot">
          <span className="muted small">
            {scheduled ? "It runs on your server, also while Termlab is closed." : initial ? "The URL stays the same." : "Its URL is made when you save: copy it from the list."}
          </span>
          <button type="button" className="btn small" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn small primary" disabled={busy}>
            {busy ? "Saving…" : initial ? "Save changes" : scheduled ? "Create schedule" : "Create webhook"}
          </button>
        </div>
      </form>
    </section>
  );
}

/** When a schedule runs: on some days at a time, every hour, or cron; checked by the server. */
function SchedulePicker({ schedule, timezone, onChange }: { schedule: string; timezone: string; onChange(s: string, tz: string): void }) {
  const initial = useMemo(() => parseCron(schedule), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [mode, setMode] = useState<Mode>(initial.mode);
  const [time, setTime] = useState(initial.mode === "daily" ? `${pad(initial.hour)}:${pad(initial.minute)}` : "09:00");
  const [days, setDays] = useState<number[]>(initial.mode === "daily" ? initial.days : [1, 2, 3, 4, 5]);
  const [minute, setMinute] = useState(initial.mode === "hourly" ? initial.minute : 0);
  const [custom, setCustom] = useState(initial.mode === "custom" ? schedule : "0 9 * * 1-5");
  const zones = useMemo(() => timeZones(timezone), [timezone]);
  const [runs, setRuns] = useState<string[]>([]);
  const [problem, setProblem] = useState<string | null>(null);

  function cronFor(m: Mode, t = time, d = days, min = minute, c = custom): string {
    if (m === "hourly") return `${min} * * * *`;
    if (m === "custom") return c;
    const [h, mm] = t.split(":").map(Number);
    return `${mm || 0} ${h || 0} * * ${daysField(d)}`;
  }

  useEffect(() => {
    const t = window.setTimeout(async () => {
      try {
        const data = await server<{ next_runs: string[] }>("POST", "/api/machine/schedules/preview", { schedule, timezone });
        setRuns(data.next_runs);
        setProblem(null);
      } catch (e) {
        setRuns([]);
        setProblem(failure(e));
      }
    }, 300);
    return () => window.clearTimeout(t);
  }, [schedule, timezone]);

  const modes: { value: Mode; label: string }[] = [
    { value: "daily", label: "On days" },
    { value: "hourly", label: "Every hour" },
    { value: "custom", label: "Cron" },
  ];

  return (
    <fieldset className="field">
      <legend className="label">When it runs</legend>
      <div role="radiogroup" aria-label="How often" className="segmented dark auto-seg">
        {modes.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={mode === o.value}
            className={mode === o.value ? "on" : ""}
            onClick={() => {
              const next = o.value === "custom" && mode !== "custom" ? cronFor(mode) : cronFor(o.value);
              setMode(o.value);
              if (o.value === "custom") setCustom(next);
              onChange(next, timezone);
            }}
          >
            {o.label}
          </button>
        ))}
      </div>
      {mode === "daily" && (
        <div className="auto-when">
          <div className="chips" role="group" aria-label="Days">
            {DAYS.map((d) => {
              const on = days.includes(d.n);
              return (
                <button
                  key={d.n}
                  type="button"
                  aria-pressed={on}
                  aria-label={d.long}
                  className={`chip${on ? " on" : ""}`}
                  onClick={() => {
                    const next = on ? days.filter((x) => x !== d.n) : [...days, d.n];
                    if (next.length === 0) return;
                    setDays(next);
                    onChange(cronFor("daily", time, next), timezone);
                  }}
                >
                  {d.short}
                </button>
              );
            })}
          </div>
          <input
            className="input auto-time"
            type="time"
            aria-label="At"
            required
            value={time}
            onChange={(e) => {
              setTime(e.target.value);
              if (e.target.value) onChange(cronFor("daily", e.target.value), timezone);
            }}
          />
        </div>
      )}
      {mode === "hourly" && (
        <label className="check small">
          At
          <input
            className="input auto-minute"
            type="number"
            min={0}
            max={59}
            value={minute}
            onChange={(e) => {
              const n = Math.min(59, Math.max(0, Math.floor(Number(e.target.value) || 0)));
              setMinute(n);
              onChange(cronFor("hourly", time, days, n), timezone);
            }}
          />
          minutes past the hour
        </label>
      )}
      {mode === "custom" && (
        <>
          <input
            className="input mono"
            aria-label="Cron expression"
            value={custom}
            spellCheck={false}
            onChange={(e) => {
              setCustom(e.target.value);
              onChange(e.target.value, timezone);
            }}
          />
          <span className="muted small">
            Minute, hour, day of the month, month, day of the week: <code>30 7 * * 1</code> is Mondays at 07:30, <code>0 */4 * * *</code> every 4
            hours. At least 5 minutes apart.
          </span>
        </>
      )}
      <select className="select" aria-label="Time zone" value={timezone} onChange={(e) => onChange(schedule, e.target.value)}>
        {zones.map((z) => (
          <option key={z} value={z}>
            {z.replaceAll("_", " ")}
          </option>
        ))}
      </select>
      <span className={`small ${problem ? "error-text" : "muted"}`} aria-live="polite">
        {problem ?? (runs.length > 0 ? `Next: ${runs.slice(0, 3).map((r) => formatRun(r, timezone)).join(" · ")}` : "")}
      </span>
    </fieldset>
  );
}
