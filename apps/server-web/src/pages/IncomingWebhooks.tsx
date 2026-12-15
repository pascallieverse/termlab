import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/el/button';
import { Panel } from '@/components/el/panel';
import { Segmented } from '@/components/el/segmented';
import { Pill, type Tone } from '@/components/el/status';
import { useToast } from '@/components/el/toast';
import { HeadActions } from '@/layouts/SettingsLayout';
import { api, errorMessage } from '@/lib/api';
import { timeAgo } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useLive } from '@/live/LiveProvider';
import { effectivePermission, type IncomingCall, type IncomingHook, type PermissionPreset, type SessionLabel } from '@/types';
import { PRESETS, preset as findPreset, type HookPreset } from '@/shared/hook-presets';
import { SchedulePicker, browserTimeZone, describeSchedule, formatRun, timeUntil } from './schedule-ui';
import { Field, LabelChip, inputClass, labelHex, selectClass, useScrollIntoView } from './webhook-ui';

type Kind = IncomingHook['kind'];

const PERMISSIONS: { value: PermissionPreset; label: string; desc: string }[] = [
    { value: 'ask_first', label: 'Ask first', desc: 'You approve every edit and command, from here or the app.' },
    { value: 'auto_edit', label: 'Auto-edit', desc: 'Edits go ahead; commands wait for you.' },
    {
        value: 'full_auto',
        label: 'Full auto',
        desc: 'No prompts. Anyone with the URL can then run commands on this computer through the agent.',
    },
];

/** Full auto on a schedule has no URL to leak, but nobody watches it either. */
const FULL_AUTO_SCHEDULED = 'No prompts: the agent edits and runs commands on its own, with nobody watching.';

const PERMISSION_LABEL = Object.fromEntries(PERMISSIONS.map((p) => [p.value, p.label])) as Record<PermissionPreset, string>;

const CALL: Record<IncomingCall['status'], { label: string; tone: Tone }> = {
    started: { label: 'Started', tone: 'ok' },
    pending: { label: 'Starting', tone: 'off' },
    failed: { label: 'Failed', tone: 'bad' },
    offline: { label: 'Offline', tone: 'bad' },
    disabled: { label: 'Turned off', tone: 'off' },
    no_answer: { label: 'No answer', tone: 'bad' },
    skipped: { label: 'Skipped', tone: 'off' },
    missed: { label: 'Missed', tone: 'bad' },
};

const WORDS: Record<Kind, { one: string; add: string; title: string; added: string; deleteNote: string }> = {
    webhook: {
        one: 'webhook',
        add: 'Add incoming webhook',
        title: 'Incoming webhooks',
        added: 'Incoming webhook added. Reveal its URL to use it.',
        deleteNote: 'Its URL stops working.',
    },
    schedule: {
        one: 'schedule',
        add: 'Add schedule',
        title: 'Schedules',
        added: 'Schedule added.',
        deleteNote: 'No more sessions start from it.',
    },
};

/**
 * Settings › Webhooks › Incoming (URLs that start sessions), and Settings › Schedules
 * (times that start sessions): the same kind of thing on the server, started differently.
 */
export function IncomingWebhooks({ kind = 'webhook' }: { kind?: Kind }) {
    const words = WORDS[kind];
    const toast = useToast();
    const live = useLive();
    const [hooks, setHooks] = useState<IncomingHook[] | null>(null);
    const [selectedId, setSelectedId] = useState<number | null>(null);
    const [calls, setCalls] = useState<IncomingCall[]>([]);
    const [form, setForm] = useState<'new' | IncomingHook | null>(null);
    // Each computer's labels, by machine id.
    const [labels, setLabels] = useState<Record<string, SessionLabel[]>>({});

    const load = useCallback(async () => {
        try {
            const data = await api.get<{ hooks: IncomingHook[]; labels?: Record<string, SessionLabel[]> }>('/api/incoming');
            // Servers before 0.2.31 send no kind: all webhooks.
            const mine = data.hooks.filter((h) => (h.kind ?? 'webhook') === kind);
            setHooks(mine);
            setLabels(data.labels ?? {});
            // The open one stays open; a single one opens by itself.
            setSelectedId((id) => (mine.some((h) => h.id === id) ? id : mine.length === 1 ? mine[0].id : null));
            if (mine.length === 0) setForm((f) => f ?? 'new');
        } catch (e) {
            toast.error(errorMessage(e, `Could not load the ${words.title.toLowerCase()}.`));
        }
    }, [toast, kind, words]);

    const loadCalls = useCallback(async (id: number) => {
        try {
            setCalls(await api.get<IncomingCall[]>(`/api/incoming/${id}/calls`));
        } catch {
            setCalls([]);
        }
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    useEffect(() => {
        if (selectedId !== null) void loadCalls(selectedId);
        else setCalls([]);
    }, [selectedId, loadCalls]);

    async function refresh() {
        await load();
        if (selectedId !== null) await loadCalls(selectedId);
    }

    const [deleting, setDeleting] = useState<number | null>(null);

    async function setEnabled(h: IncomingHook, enabled: boolean) {
        try {
            await api.patch(`/api/incoming/${h.id}`, { enabled });
            await load();
        } catch (e) {
            toast.error(errorMessage(e, `Could not change the ${words.one}.`));
        }
    }

    async function remove(h: IncomingHook) {
        try {
            await api.del(`/api/incoming/${h.id}`);
            setDeleting(null);
            toast.success(kind === 'schedule' ? 'Schedule deleted.' : 'Incoming webhook deleted.');
            await load();
        } catch (e) {
            toast.error(errorMessage(e, `Could not delete the ${words.one}.`));
        }
    }

    const agentName = (h: IncomingHook) =>
        live.projects[h.machine_id]?.agents.find((a) => a.agent === h.agent)?.name ?? h.agent;

    return (
        <>
            <HeadActions>
                <Button aria-expanded={form !== null} aria-controls="hook-form" onClick={() => setForm(form ? null : 'new')}>
                    {form ? 'Close form' : words.add}
                </Button>
            </HeadActions>

            {form && (
                <HookForm
                    key={form === 'new' ? 'new' : form.id}
                    initial={form === 'new' ? null : form}
                    kind={kind}
                    labels={labels}
                    onLabels={(id, list) => setLabels((all) => ({ ...all, [id]: list }))}
                    canCancel={(hooks?.length ?? 0) > 0}
                    onCancel={() => setForm(null)}
                    onSaved={async (hook, created) => {
                        setForm(null);
                        await load();
                        setSelectedId(hook.id);
                        toast.success(created ? words.added : 'Changes saved.');
                    }}
                />
            )}

            <Panel title={words.title} titleId={`${kind}-heading`}>
                {hooks === null ? (
                    <p className="m-0 px-5 py-6 text-dim">Loading…</p>
                ) : hooks.length === 0 ? (
                    <p className="m-0 px-5 py-6 text-dim">
                        {kind === 'schedule'
                            ? 'None yet. A schedule starts a session at set times, like a nightly dependency update or a Monday summary of last week’s commits.'
                            : 'None yet. An incoming webhook gives you a URL: when GitHub, a CI job, a form or a phone shortcut calls it, Termlab starts a session with the request as its first message.'}
                    </p>
                ) : (
                    hooks.map((h) => {
                        const on = h.id === selectedId;

                        return (
                            <div
                                key={h.id}
                                className={cn(
                                    'border-t border-line-soft first:border-t-0',
                                    on && 'bg-selected shadow-[inset_3px_0_0_var(--color-amber)]',
                                )}
                            >
                                <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4">
                                    <button
                                        type="button"
                                        aria-expanded={on}
                                        aria-controls={`hook-${h.id}`}
                                        onClick={() => setSelectedId(on ? null : h.id)}
                                        className="flex min-h-11 min-w-0 flex-[1_1_360px] cursor-pointer flex-col gap-1 border-0 bg-transparent p-0 text-left text-inherit"
                                    >
                                        <span className="flex items-center gap-2 text-sm font-medium">
                                            <span aria-hidden="true" className={cn('text-xs text-dim transition-transform', on && 'rotate-90')}>
                                                ▶
                                            </span>
                                            {h.name}
                                        </span>
                                        {kind === 'schedule' ? (
                                            <span className="text-xs text-faint">
                                                {describeSchedule(h.schedule)} ({h.timezone.replaceAll('_', ' ')})
                                            </span>
                                        ) : (
                                            <span className="truncate font-mono text-xs text-faint">{h.url_hint}</span>
                                        )}
                                        <span className="text-[13px] text-dim">
                                            {agentName(h)} in {h.project_template ? 'the project the request names' : h.project}
                                            {h.machine ? ` on ${h.machine}` : ''} · {PERMISSION_LABEL[h.permission]}
                                        </span>
                                        {(h.label_ids.length > 0 || h.labels_template) && (
                                            <span className="flex flex-wrap items-center gap-1.5">
                                                {h.label_ids.map((id) => {
                                                    const l = labels[h.machine_id]?.find((x) => x.id === id);

                                                    return l ? <LabelChip key={id} name={l.name} color={l.color} /> : null;
                                                })}
                                                {h.labels_template && <span className="text-xs text-dim">+ labels from the request</span>}
                                            </span>
                                        )}
                                    </button>
                                    <div className="flex flex-wrap items-center gap-4">
                                        <span className="text-[13px] text-dim">
                                            {kind === 'schedule'
                                                ? h.next_run_at
                                                    ? `Next run ${timeUntil(h.next_run_at)}`
                                                    : 'Not running'
                                                : h.last_call_at
                                                  ? `Called ${timeAgo(h.last_call_at)}`
                                                  : 'Not called yet'}
                                        </span>
                                        {h.project_missing && <Pill tone="bad">Project missing</Pill>}
                                        <button
                                            type="button"
                                            role="switch"
                                            aria-checked={h.enabled}
                                            aria-label={`${h.name}: ${h.enabled ? 'on' : 'off'}`}
                                            title={h.enabled ? (kind === 'schedule' ? 'Turn off: no runs until it’s back on' : 'Turn off: calls get 403') : 'Turn on'}
                                            onClick={() => void setEnabled(h, !h.enabled)}
                                            className="cursor-pointer border-0 bg-transparent p-0"
                                        >
                                            <Pill tone={h.enabled ? 'ok' : 'off'}>{h.enabled ? 'On' : 'Off'}</Pill>
                                        </button>
                                        <Button variant="outline" size="sm" onClick={() => setForm(h)}>
                                            Edit
                                        </Button>
                                        <Button variant="danger" size="sm" onClick={() => setDeleting(h.id)}>
                                            Delete
                                        </Button>
                                    </div>
                                </div>
                                {deleting === h.id && (
                                    <div role="alert" className="mx-5 mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-bad-line bg-bad-bg p-3">
                                        <p className="m-0 text-sm text-ink">
                                            Delete “{h.name}” and its log? {words.deleteNote}
                                        </p>
                                        <div className="flex gap-2">
                                            <Button variant="danger" size="sm" onClick={() => void remove(h)}>
                                                Delete {words.one}
                                            </Button>
                                            <Button variant="outline" size="sm" onClick={() => setDeleting(null)}>
                                                Cancel
                                            </Button>
                                        </div>
                                    </div>
                                )}
                                {on && <HookDetails key={h.id} hook={h} calls={calls} onChanged={refresh} onRefresh={() => void refresh()} />}
                            </div>
                        );
                    })
                )}
            </Panel>
        </>
    );
}

type ProjectMode = 'fixed' | 'request';

const CUSTOM_MODEL = '__custom__';

function HookForm({
    initial,
    kind,
    labels: allLabels,
    onLabels,
    canCancel,
    onCancel,
    onSaved,
}: {
    initial: IncomingHook | null;
    kind: Kind;
    labels: Record<string, SessionLabel[]>;
    /** A label was made on a computer: its labels now. */
    onLabels: (machineId: number, labels: SessionLabel[]) => void;
    canCancel: boolean;
    onCancel: () => void;
    onSaved: (hook: IncomingHook, created: boolean) => void | Promise<void>;
}) {
    const live = useLive();
    // Computers whose Termlab reported its projects (online or not: the hook waits for it).
    const machines = live.machines.filter((m) => (live.projects[m.id]?.projects.length ?? 0) > 0);
    const [name, setName] = useState(initial?.name ?? '');
    const [machineId, setMachineId] = useState<number | null>(initial?.machine_id ?? machines[0]?.id ?? null);
    const mp = machineId !== null ? live.projects[machineId] : undefined;
    const [projectMode, setProjectMode] = useState<ProjectMode>(initial?.project_template ? 'request' : 'fixed');
    const [projectTemplate, setProjectTemplate] = useState(initial?.project_template || '{{body.project}}');
    // The fixed project, or the fallback for a request's that doesn't match (0: none).
    const [folderId, setFolderId] = useState<number>(
        initial ? (initial.folder_id ?? 0) : (mp?.projects[0]?.id ?? 0),
    );
    const [labelIds, setLabelIds] = useState<number[]>(initial?.label_ids ?? []);
    const [labelsTemplate, setLabelsTemplate] = useState(initial?.labels_template ?? '');
    const [createLabels, setCreateLabels] = useState(initial?.create_labels ?? false);
    const [agent, setAgent] = useState<string | null>(
        initial?.agent ?? mp?.agents.find((a) => a.agent !== 'shell')?.agent ?? mp?.agents[0]?.agent ?? null,
    );
    const [permission, setPermission] = useState<PermissionPreset>(initial?.permission ?? 'ask_first');
    const [model, setModel] = useState(initial?.model ?? '');
    // A model the agent doesn't list: typed in.
    const [customModel, setCustomModel] = useState(
        !!initial?.model && !(mp?.agents.find((a) => a.agent === initial.agent)?.models ?? []).includes(initial.model),
    );
    const scheduled = kind === 'schedule';
    const [title, setTitle] = useState(initial?.title ?? '');
    const [message, setMessage] = useState(initial?.message ?? (scheduled ? '' : '{{body}}'));
    const [notify, setNotify] = useState(initial?.notify ?? true);
    const [presetId, setPresetId] = useState(initial?.preset ?? '');
    const [filterTemplate, setFilterTemplate] = useState(initial?.filter_template ?? '');
    const [filterValues, setFilterValues] = useState(initial?.filter_values ?? '');
    const [schedule, setSchedule] = useState(initial?.schedule || '0 9 * * 1-5');
    const [timezone, setTimezone] = useState(initial?.timezone || browserTimeZone());
    const [skipBusy, setSkipBusy] = useState(initial?.skip_busy ?? true);

    /** Fills the form from a ready-made webhook; blank leaves what's typed. */
    function applyPreset(p: HookPreset | undefined) {
        const before = findPreset(presetId);
        setPresetId(p?.id ?? '');
        if (!p) return;
        if (!name.trim() || name === before?.name) setName(p.name);
        if (p.projectTemplate) {
            setProjectMode('request');
            setProjectTemplate(p.projectTemplate);
            // A repository whose name matches no project is refused, not sent somewhere else.
            setFolderId(0);
        } else {
            setProjectMode('fixed');
            if (!folderId) setFolderId(mp?.projects[0]?.id ?? 0);
        }
        setTitle(p.title);
        setMessage(p.message);
        setLabelsTemplate(p.labelsTemplate ?? '');
        setFilterTemplate(p.filterTemplate ?? '');
        setFilterValues(p.filterValues ?? '');
    }
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const info = mp?.agents.find((a) => a.agent === agent);
    const shell = agent === 'shell';
    const box = useScrollIntoView<HTMLElement>();

    const machineLabels = machineId !== null ? (allLabels[machineId] ?? []) : [];
    const machineName = live.machines.find((m) => m.id === machineId)?.name ?? 'this computer';

    function pickMachine(id: number) {
        const next = live.projects[id];
        setMachineId(id);
        setFolderId(projectMode === 'request' ? 0 : (next?.projects[0]?.id ?? 0));
        // Labels are each computer's own.
        setLabelIds([]);
        setAgent(next?.agents.find((a) => a.agent === agent)?.agent ?? next?.agents[0]?.agent ?? null);
    }

    async function submit(e: FormEvent) {
        e.preventDefault();
        const request = projectMode === 'request' && !scheduled;
        if (machineId === null || !agent || (!request && !folderId) || (request && !projectTemplate.trim())) {
            setError(request ? 'Say where the project comes from, like {{body.project}}.' : 'Pick a computer, a project and an agent.');

            return;
        }
        if (filterTemplate.trim() && !filterValues.trim()) {
            setError('Say which values of the filter start a session, or clear the filter.');

            return;
        }
        setBusy(true);
        setError(null);
        const body = {
            name: name.trim(),
            machine_id: machineId,
            folder_id: folderId,
            project_template: request ? projectTemplate.trim() : '',
            label_ids: labelIds.filter((id) => machineLabels.some((l) => l.id === id)),
            labels_template: scheduled ? '' : labelsTemplate.trim(),
            create_labels: createLabels && !scheduled,
            agent,
            permission: effectivePermission(permission, info),
            model: info?.model_flag ? model.trim() : '',
            title: title.trim(),
            message,
            notify: notify && !shell,
            preset: presetId,
            ...(scheduled
                ? { schedule, timezone, skip_busy: skipBusy }
                : { filter_template: filterTemplate.trim(), filter_values: filterTemplate.trim() ? filterValues.trim() : '' }),
            ...(initial ? {} : { kind }),
        };
        try {
            const hook = initial
                ? await api.patch<IncomingHook>(`/api/incoming/${initial.id}`, body)
                : await api.post<IncomingHook>('/api/incoming', body);
            await onSaved(hook, !initial);
        } catch (err) {
            setError(errorMessage(err, `Could not save the ${scheduled ? 'schedule' : 'webhook'}.`));
        } finally {
            setBusy(false);
        }
    }

    if (machines.length === 0) {
        return (
            <section ref={box} id="hook-form" className="rounded-[14px] border border-amber-line bg-panel p-6 text-sm text-dim max-sm:p-4">
                Pair a computer running Termlab 0.2.9 or newer first: {scheduled ? 'a schedule' : 'an incoming webhook'} starts its sessions there.
            </section>
        );
    }

    return (
        <section
            ref={box}
            id="hook-form"
            aria-labelledby="hook-form-heading"
            className="flex flex-col gap-5 rounded-[14px] border border-amber-line bg-panel p-6 max-sm:p-4"
        >
            <h2 id="hook-form-heading" className="m-0 text-lg font-semibold">
                {initial ? `Edit ${initial.name}` : scheduled ? 'New schedule' : 'New incoming webhook'}
            </h2>
            <form onSubmit={submit} className="flex flex-col gap-5">
                {!scheduled && !initial && (
                    <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                        <legend className="pb-2 text-sm font-medium">Start from</legend>
                        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(220px,100%),1fr))] gap-2">
                            {[undefined, ...PRESETS].map((p) => {
                                const on = (p?.id ?? '') === presetId;

                                return (
                                    <button
                                        key={p?.id ?? 'blank'}
                                        type="button"
                                        aria-pressed={on}
                                        onClick={() => applyPreset(p)}
                                        className={cn(
                                            'flex cursor-pointer flex-col gap-1 rounded-[10px] border p-3 text-left',
                                            on ? 'border-amber-line bg-raised' : 'border-line bg-transparent hover:bg-raised',
                                        )}
                                    >
                                        <span className="text-sm font-medium text-ink">{p?.label ?? 'Blank'}</span>
                                        <span className="text-[13px] leading-snug text-dim">
                                            {p?.desc ?? 'Fill in the templates yourself, for a form, a phone shortcut or any other service.'}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    </fieldset>
                )}
                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(260px,100%),1fr))] gap-4">
                    <Field id="hook-name" label="Name">
                        <input
                            id="hook-name"
                            required
                            maxLength={100}
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            placeholder={scheduled ? 'Nightly dependency update' : 'Fix GitHub issues'}
                            className={inputClass}
                        />
                    </Field>
                    <Field id="hook-machine" label="Computer">
                        <select
                            id="hook-machine"
                            value={machineId ?? ''}
                            onChange={(e) => pickMachine(Number(e.target.value))}
                            className={selectClass}
                        >
                            {machines.map((m) => (
                                <option key={m.id} value={m.id}>
                                    {m.name}
                                    {m.online ? '' : ' (offline)'}
                                </option>
                            ))}
                        </select>
                    </Field>
                    <Field id="hook-agent" label="Agent">
                        <select
                            id="hook-agent"
                            value={agent ?? ''}
                            onChange={(e) => {
                                setAgent(e.target.value);
                                setModel('');
                                setCustomModel(false);
                            }}
                            className={selectClass}
                        >
                            {/* The webhook's text is the first message: only agents that take one. */}
                            {mp?.agents.filter((a) => a.initial_prompt !== false).map((a) => (
                                <option key={a.agent} value={a.agent}>
                                    {a.name}
                                </option>
                            ))}
                        </select>
                    </Field>
                    {!shell && (
                        <Field id="hook-model" label="Model">
                            <select
                                id="hook-model"
                                value={info?.model_flag ? (customModel ? CUSTOM_MODEL : model) : ''}
                                disabled={!info?.model_flag}
                                onChange={(e) => {
                                    const v = e.target.value;
                                    setCustomModel(v === CUSTOM_MODEL);
                                    if (v !== CUSTOM_MODEL) setModel(v);
                                }}
                                className={selectClass}
                            >
                                {info?.model_flag ? (
                                    <>
                                        <option value="">Default (the agent's own setting)</option>
                                        {info.models.map((m) => (
                                            <option key={m} value={m}>
                                                {m}
                                            </option>
                                        ))}
                                        <option value={CUSTOM_MODEL}>Other…</option>
                                    </>
                                ) : (
                                    <option value="">Set in {info?.name ?? 'the agent'}'s own config</option>
                                )}
                            </select>
                            {customModel && info?.model_flag && (
                                <input
                                    aria-label="Model name"
                                    value={model}
                                    onChange={(e) => setModel(e.target.value)}
                                    placeholder="claude-opus-5-5"
                                    autoFocus
                                    className={cn(inputClass, 'font-mono text-sm')}
                                />
                            )}
                        </Field>
                    )}
                </div>

                {scheduled && (
                    <SchedulePicker
                        schedule={schedule}
                        timezone={timezone}
                        onChange={(s, tz) => {
                            setSchedule(s);
                            setTimezone(tz);
                        }}
                    />
                )}

                <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0">
                    <legend className="pb-2 text-sm font-medium">Project</legend>
                    {!scheduled && (
                        <Segmented<ProjectMode>
                            label="Where the project comes from"
                            options={[
                                { value: 'fixed', label: 'One project' },
                                { value: 'request', label: 'From the request' },
                            ]}
                            value={projectMode}
                            onChange={(m) => {
                                setProjectMode(m);
                                if (m === 'fixed' && !folderId) setFolderId(mp?.projects[0]?.id ?? 0);
                            }}
                            className="self-start"
                        />
                    )}
                    {projectMode === 'fixed' || scheduled ? (
                        <select
                            id="hook-project"
                            aria-label="Project"
                            value={folderId}
                            onChange={(e) => setFolderId(Number(e.target.value))}
                            className={cn(selectClass, 'max-w-[420px]')}
                        >
                            <ProjectOptions initial={initial} folderId={folderId} projects={mp?.projects ?? []} />
                        </select>
                    ) : (
                        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(260px,100%),1fr))] gap-4">
                            <Field
                                id="hook-project-template"
                                label="Project name"
                                hint={`Matched to a project's name or folder name (any capitals) or its full path on ${machineName}.`}
                            >
                                <input
                                    id="hook-project-template"
                                    value={projectTemplate}
                                    onChange={(e) => setProjectTemplate(e.target.value)}
                                    placeholder="{{body.repository.name}}"
                                    className={cn(inputClass, 'font-mono text-sm')}
                                />
                            </Field>
                            <Field id="hook-project-fallback" label="When nothing matches">
                                <select
                                    id="hook-project-fallback"
                                    value={folderId}
                                    onChange={(e) => setFolderId(Number(e.target.value))}
                                    className={selectClass}
                                >
                                    <option value={0}>Refuse the call (422)</option>
                                    <ProjectOptions initial={initial} folderId={folderId} projects={mp?.projects ?? []} prefix="Use " />
                                </select>
                            </Field>
                        </div>
                    )}
                </fieldset>

                <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0">
                    <legend className="pb-2 text-sm font-medium">
                        Labels <span className="font-normal text-dim">(optional)</span>
                    </legend>
                    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Labels every session gets">
                        {machineLabels.map((l) => {
                                const on = labelIds.includes(l.id);

                                return (
                                    <button
                                        key={l.id}
                                        type="button"
                                        aria-pressed={on}
                                        onClick={() => setLabelIds((ids) => (on ? ids.filter((x) => x !== l.id) : [...ids, l.id]))}
                                        className={cn(
                                            'inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-full border px-3 text-[13px]',
                                            on ? 'bg-raised text-ink' : 'border-line bg-transparent text-dim hover:text-ink',
                                        )}
                                        style={on ? { borderColor: labelHex(l.color) } : undefined}
                                    >
                                        <span aria-hidden="true" className="size-2.5 rounded-full" style={{ background: labelHex(l.color) }} />
                                        {l.name}
                                        {on && <span aria-hidden="true">✓</span>}
                                    </button>
                                );
                            })}
                        {machineId !== null && (
                            <NewLabel
                                machineId={machineId}
                                onMade={(label, list) => {
                                    onLabels(machineId, list);
                                    setLabelIds((ids) => (ids.includes(label.id) ? ids : [...ids, label.id]));
                                }}
                            />
                        )}
                    </div>
                    {machineLabels.length === 0 && (
                        <span className="text-[13px] text-dim">
                            No labels on {machineName} yet. New label makes one there, the same as in Termlab.
                        </span>
                    )}
                    {!scheduled && (
                        <Field
                            id="hook-labels-template"
                            label="Labels from the request"
                            optional
                            hint="Label names, as a JSON list or separated by commas, matched whatever their capitals."
                        >
                            <input
                                id="hook-labels-template"
                                value={labelsTemplate}
                                onChange={(e) => setLabelsTemplate(e.target.value)}
                                placeholder="{{body.labels}}"
                                className={cn(inputClass, 'max-w-[420px] font-mono text-sm')}
                            />
                        </Field>
                    )}
                    {!scheduled && labelsTemplate.trim() && (
                        <label className="flex cursor-pointer items-center gap-2 text-sm">
                            <input
                                type="checkbox"
                                checked={createLabels}
                                onChange={(e) => setCreateLabels(e.target.checked)}
                                className="size-[18px] accent-amber"
                            />
                            Make labels that don't exist yet (grey)
                        </label>
                    )}
                </fieldset>

                <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                    <legend className="pb-2 text-sm font-medium">Permissions</legend>
                    <Segmented
                        label="Permissions"
                        options={PERMISSIONS.filter((p) => !info?.permissions || info.permissions.includes(p.value))}
                        value={effectivePermission(permission, info)}
                        onChange={setPermission}
                        className="self-start"
                    />
                    <span className={cn('text-[13px]', effectivePermission(permission, info) === 'full_auto' ? 'text-bad' : 'text-dim')}>
                        {scheduled && effectivePermission(permission, info) === 'full_auto'
                            ? FULL_AUTO_SCHEDULED
                            : PERMISSIONS.find((p) => p.value === effectivePermission(permission, info))?.desc}
                    </span>
                    {scheduled && effectivePermission(permission, info) !== 'full_auto' && (
                        <span className="text-[13px] text-dim">A run at night waits at the first prompt until you answer it.</span>
                    )}
                </fieldset>

                {!scheduled && (
                    <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0">
                        <legend className="pb-2 text-sm font-medium">
                            Only when <span className="font-normal text-dim">(optional)</span>
                        </legend>
                        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(260px,100%),1fr))] gap-4">
                            <Field
                                id="hook-filter"
                                label="This, filled in from the request"
                                hint="Blank: every call starts a session."
                            >
                                <input
                                    id="hook-filter"
                                    value={filterTemplate}
                                    onChange={(e) => setFilterTemplate(e.target.value)}
                                    placeholder="{{headers.x-github-event}}/{{body.action}}"
                                    spellCheck={false}
                                    className={cn(inputClass, 'font-mono text-sm')}
                                />
                            </Field>
                            <Field
                                id="hook-filter-values"
                                label="Is one of"
                                hint="Separated by commas, any capitals. Other calls are answered 200 and logged as skipped."
                            >
                                <input
                                    id="hook-filter-values"
                                    value={filterValues}
                                    disabled={!filterTemplate.trim()}
                                    onChange={(e) => setFilterValues(e.target.value)}
                                    placeholder="issues/opened, issues/reopened"
                                    spellCheck={false}
                                    className={cn(inputClass, 'font-mono text-sm disabled:opacity-60')}
                                />
                            </Field>
                        </div>
                    </fieldset>
                )}

                <Field
                    id="hook-message"
                    label={shell ? 'Command' : scheduled ? 'What the agent should do' : 'First message'}
                    hint={scheduled ? 'Sent as written as the session’s first message, each time it runs.' : <TemplateHelp />}
                >
                    <textarea
                        id="hook-message"
                        rows={4}
                        value={message}
                        onChange={(e) => setMessage(e.target.value)}
                        placeholder={
                            scheduled
                                ? 'Update the dependencies, run the tests, and open a pull request if they pass.'
                                : 'Fix this issue: {{body.issue.title}}\n\n{{body.issue.body}}'
                        }
                        className={cn(inputClass, 'py-2.5 font-mono text-sm')}
                    />
                </Field>
                <Field
                    id="hook-title"
                    label="Session title"
                    optional
                    hint={
                        scheduled
                            ? 'Blank: Termlab names it as usual.'
                            : 'Blank: Termlab names it as usual. Needs Termlab 0.2.14 on the computer.'
                    }
                >
                    <input
                        id="hook-title"
                        maxLength={500}
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        placeholder={scheduled ? 'Dependency update' : '#{{body.issue.number}} {{body.issue.title}}'}
                        className={cn(inputClass, 'font-mono text-sm')}
                    />
                </Field>

                {!shell && (
                    <label className="flex cursor-pointer items-center gap-2 text-sm">
                        <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} className="size-[18px] accent-amber" />
                        Notify me when the session needs input
                    </label>
                )}
                {scheduled && (
                    <label className="flex cursor-pointer items-start gap-2 text-sm">
                        <input
                            type="checkbox"
                            checked={skipBusy}
                            onChange={(e) => setSkipBusy(e.target.checked)}
                            className="mt-0.5 size-[18px] shrink-0 accent-amber"
                        />
                        <span>
                            Skip a run while the last session it started is still running or waiting for you
                            <span className="block text-[13px] text-dim">So a slow run, or one waiting for an approval, doesn’t pile up new ones.</span>
                        </span>
                    </label>
                )}

                {error && (
                    <p role="alert" className="m-0 text-sm text-bad">
                        {error}
                    </p>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5">
                    <span className="text-sm text-dim">
                        {scheduled
                            ? 'Runs that find the computer offline wait up to 30 minutes for it.'
                            : initial
                              ? 'The URL stays the same.'
                              : 'Its URL is created when you save.'}
                    </span>
                    <div className="flex gap-2">
                        {(canCancel || initial) && (
                            <Button variant="outline" onClick={onCancel}>
                                Cancel
                            </Button>
                        )}
                        <Button type="submit" disabled={busy}>
                            {initial ? 'Save changes' : scheduled ? 'Create schedule' : 'Create webhook'}
                        </Button>
                    </div>
                </div>
            </form>
        </section>
    );
}

const LABEL_COLOR_NAMES = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink', 'gray'];

/** Makes a label on the computer (Termlab keeps them), from a name and a colour. */
function NewLabel({ machineId, onMade }: { machineId: number; onMade: (label: SessionLabel, labels: SessionLabel[]) => void }) {
    const [open, setOpen] = useState(false);
    const [name, setName] = useState('');
    const [color, setColor] = useState('blue');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function make() {
        if (!name.trim()) return;
        setBusy(true);
        setError(null);
        try {
            const data = await api.post<{ label: SessionLabel; labels: SessionLabel[] }>(`/api/machines/${machineId}/labels`, {
                name: name.trim(),
                color,
            });
            onMade(data.label, data.labels);
            setName('');
            setOpen(false);
        } catch (e) {
            setError(errorMessage(e, 'Could not make the label.'));
        } finally {
            setBusy(false);
        }
    }

    if (!open) {
        return (
            <button
                type="button"
                onClick={() => setOpen(true)}
                className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-full border border-dashed border-line-strong bg-transparent px-3 text-[13px] text-dim hover:text-ink"
            >
                <span aria-hidden="true">+</span> New label
            </button>
        );
    }

    return (
        <div className="flex basis-full flex-col gap-2 rounded-[10px] border border-line bg-surface p-3">
            <div className="flex flex-wrap items-center gap-2">
                <input
                    aria-label="Label name"
                    value={name}
                    maxLength={32}
                    autoFocus
                    onChange={(e) => setName(e.target.value)}
                    onKeyDown={(e) => {
                        // Enter makes the label, not the webhook.
                        if (e.key === 'Enter') {
                            e.preventDefault();
                            void make();
                        } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setOpen(false);
                        }
                    }}
                    placeholder="Label name"
                    className={cn(inputClass, 'min-h-9 w-[200px] text-sm')}
                />
                <div role="radiogroup" aria-label="Colour" className="flex flex-wrap gap-1">
                    {LABEL_COLOR_NAMES.map((c) => (
                        <button
                            key={c}
                            type="button"
                            role="radio"
                            aria-checked={color === c}
                            aria-label={c}
                            title={c}
                            onClick={() => setColor(c)}
                            className={cn(
                                'grid size-7 cursor-pointer place-items-center rounded-full border-2 bg-transparent',
                                color === c ? 'border-ink' : 'border-transparent',
                            )}
                        >
                            <span className="size-4 rounded-full" style={{ background: labelHex(c) }} />
                        </button>
                    ))}
                </div>
                <Button size="sm" disabled={busy || !name.trim()} onClick={() => void make()}>
                    {busy ? 'Making…' : 'Make label'}
                </Button>
                <Button size="sm" variant="outline" onClick={() => setOpen(false)}>
                    Cancel
                </Button>
            </div>
            {error && (
                <p role="alert" className="m-0 text-[13px] text-bad">
                    {error}
                </p>
            )}
        </div>
    );
}

/** The computer's projects, plus the saved one when its folder is gone. */
function ProjectOptions({
    initial,
    folderId,
    projects,
    prefix = '',
}: {
    initial: IncomingHook | null;
    folderId: number;
    projects: { id: number; name: string }[];
    prefix?: string;
}) {
    return (
        <>
            {initial?.project_missing && initial.folder_id !== null && folderId === initial.folder_id && (
                <option value={initial.folder_id}>
                    {prefix}
                    {initial.project} (missing)
                </option>
            )}
            {projects.map((p) => (
                <option key={p.id} value={p.id}>
                    {prefix}
                    {p.name}
                </option>
            ))}
        </>
    );
}

function TemplateHelp() {
    const code = 'rounded bg-raised px-1 font-mono text-[12px] text-ink-soft';

    return (
        <>
            Filled from the request: <code className={code}>{'{{body}}'}</code> the whole body,{' '}
            <code className={code}>{'{{body.issue.title}}'}</code> a JSON or form field (<code className={code}>.0</code> for a
            list item), <code className={code}>{'{{query.name}}'}</code> and <code className={code}>{'{{headers.name}}'}</code>.
            Blank: the session starts without a message.
        </>
    );
}

/** An open webhook: its URL, then its recent calls, in one card. */
function HookDetails({
    hook,
    calls,
    onChanged,
    onRefresh,
}: {
    hook: IncomingHook;
    calls: IncomingCall[];
    onChanged: () => Promise<void>;
    onRefresh: () => void;
}) {
    const toast = useToast();
    const [url, setUrl] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [confirmRoll, setConfirmRoll] = useState(false);
    const scheduled = hook.kind === 'schedule';
    const setup = findPreset(hook.preset)?.setup;

    async function runNow() {
        setBusy(true);
        try {
            await api.post(`/api/incoming/${hook.id}/run`);
            toast.success(`Starting a session on ${hook.machine ?? 'the computer'}.`);
            // The computer answers within a second or two.
            window.setTimeout(onRefresh, 1500);
            onRefresh();
        } catch (e) {
            toast.error(errorMessage(e, 'Could not start it.'));
        } finally {
            setBusy(false);
        }
    }

    async function fetchUrl(path: 'url' | 'roll'): Promise<string | null> {
        setBusy(true);
        try {
            const data = await api.post<{ url: string }>(`/api/incoming/${hook.id}/${path}`);
            return data.url;
        } catch (e) {
            toast.error(errorMessage(e, 'Could not load the URL.'));

            return null;
        } finally {
            setBusy(false);
        }
    }

    async function copy() {
        // Copies without showing it.
        const value = url ?? (await fetchUrl('url'));
        if (!value) return;
        try {
            await navigator.clipboard.writeText(value);
            toast.success('URL copied.');
        } catch {
            setUrl(value);
            toast.error('Could not copy. Select the URL and copy it.');
        }
    }

    async function roll() {
        const value = await fetchUrl('roll');
        setConfirmRoll(false);
        if (!value) return;
        setUrl(value);
        toast.success('New URL made. The old one stopped working.');
        await onChanged();
    }

    return (
        <div id={`hook-${hook.id}`} className="mx-5 mb-5 overflow-hidden rounded-[12px] border border-line bg-panel">
            {scheduled ? (
                <section aria-labelledby={`runs-heading-${hook.id}`} className="flex flex-col gap-2.5 p-4">
                    <div className="flex items-center justify-between gap-3">
                        <h3 id={`runs-heading-${hook.id}`} className="m-0 text-sm font-semibold">
                            {describeSchedule(hook.schedule)}
                            <span className="font-normal text-dim"> · {hook.timezone.replaceAll('_', ' ')}</span>
                        </h3>
                        <Button variant="outline" size="sm" disabled={busy} onClick={() => void runNow()}>
                            Run now
                        </Button>
                    </div>
                    <p className="m-0 text-[13px] leading-relaxed text-dim">
                        {hook.enabled && hook.next_runs.length > 0
                            ? `Next: ${hook.next_runs.map((r) => formatRun(r, hook.timezone)).join(' · ')}`
                            : 'Turned off: it doesn’t run until you turn it back on.'}
                    </p>
                    <p className="m-0 text-[13px] leading-relaxed text-dim">
                        Run now starts a session the same way, to try it out; the next run stays when it was.
                    </p>
                    {hook.project_missing && (
                        <p role="alert" className="m-0 text-sm text-bad">
                            {hook.project} is no longer on {hook.machine ?? 'the computer'}. Edit the schedule to pick a project.
                        </p>
                    )}
                </section>
            ) : (
                <section aria-labelledby={`url-heading-${hook.id}`} className="flex flex-col gap-2.5 p-4">
                    <div className="flex items-center justify-between gap-3">
                        <h3 id={`url-heading-${hook.id}`} className="m-0 text-sm font-semibold">
                            Webhook URL
                        </h3>
                        {!confirmRoll && (
                            <button
                                type="button"
                                onClick={() => setConfirmRoll(true)}
                                className="cursor-pointer rounded-md border-0 bg-transparent px-2 py-1 text-[13px] text-dim hover:bg-raised hover:text-ink"
                            >
                                Make a new URL
                            </button>
                        )}
                    </div>
                    <div className="flex gap-2">
                        <code className="flex min-h-10 min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap rounded-lg border border-line bg-bg px-3 font-mono text-[13px] text-ink-soft [scrollbar-width:thin]">
                            {url ?? hook.url_hint}
                        </code>
                        <Button
                            variant="outline"
                            size="sm"
                            className="min-h-10"
                            disabled={busy}
                            onClick={async () => setUrl(url ? null : await fetchUrl('url'))}
                        >
                            {url ? 'Hide' : 'Reveal'}
                        </Button>
                        <Button variant="outline" size="sm" className="min-h-10" disabled={busy} onClick={() => void copy()}>
                            Copy
                        </Button>
                    </div>
                    <p className="m-0 text-[13px] leading-relaxed text-dim">
                        Paste it where the other service asks for a webhook URL (in GitHub: the repository's Settings › Webhooks).
                        Each <span className="font-mono text-ink-soft">POST</span> starts a session. Anyone with the URL can call it,
                        so keep it secret.
                    </p>
                    {confirmRoll && (
                        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-bad-line bg-bad-bg p-3">
                            <p className="m-0 text-sm text-ink">The old URL stops working right away; update whatever calls it.</p>
                            <div className="flex gap-2">
                                <Button variant="danger" size="sm" disabled={busy} onClick={() => void roll()}>
                                    Make new URL
                                </Button>
                                <Button variant="outline" size="sm" onClick={() => setConfirmRoll(false)}>
                                    Cancel
                                </Button>
                            </div>
                        </div>
                    )}
                    {setup && (
                        <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5 text-[13px] leading-relaxed text-dim">
                            {setup.map((step) => (
                                <li key={step.text}>
                                    {step.text}
                                    {step.code && (
                                        <pre className="mt-1.5 overflow-x-auto rounded-lg border border-line bg-bg p-2.5 font-mono text-[12px] text-ink-soft [scrollbar-width:thin]">
                                            {step.code}
                                        </pre>
                                    )}
                                </li>
                            ))}
                        </ol>
                    )}
                    {hook.filter_template && (
                        <p className="m-0 text-[13px] leading-relaxed text-dim">
                            Only when <code className="font-mono text-ink-soft">{hook.filter_template}</code> is{' '}
                            <code className="font-mono text-ink-soft">{hook.filter_values}</code>; other calls are skipped.
                        </p>
                    )}
                    {hook.project_missing && (
                        <p role="alert" className="m-0 text-sm text-bad">
                            {hook.project} is no longer on {hook.machine ?? 'the computer'}. Edit the webhook to pick a project.
                        </p>
                    )}
                </section>
            )}

            <section aria-labelledby={`calls-heading-${hook.id}`} className="border-t border-line">
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                    <h3 id={`calls-heading-${hook.id}`} className="m-0 text-sm font-semibold">
                        {scheduled ? 'Recent runs' : 'Recent calls'}
                    </h3>
                    <button
                        type="button"
                        onClick={onRefresh}
                        className="cursor-pointer rounded-md border-0 bg-transparent px-2 py-1 text-[13px] text-dim hover:bg-raised hover:text-ink"
                    >
                        Refresh
                    </button>
                </div>
                {calls.length === 0 ? (
                    <p className="m-0 px-4 pb-4 text-[13px] text-dim">
                        {scheduled ? 'No runs yet. They show here with what each one started.' : 'No calls yet. They show here with what each one started.'}
                    </p>
                ) : (
                    <div className="relative overflow-x-auto">
                        <table className="w-full min-w-[520px] border-collapse text-sm">
                            <thead>
                                <tr className="border-t border-line-soft text-left text-xs text-dim">
                                    <th scope="col" className="px-4 py-2 font-medium">Result</th>
                                    <th scope="col" className="px-4 py-2 font-medium">{scheduled ? 'How' : 'From'}</th>
                                    <th scope="col" className="px-4 py-2 font-medium">When</th>
                                    <th scope="col" className="px-4 py-2 font-medium">
                                        <span className="sr-only">Session</span>
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {calls.map((c) => {
                                    const st = CALL[c.status];

                                    return (
                                        <tr key={c.id} className="border-t border-line-soft align-top">
                                            <td className="px-4 py-2.5">
                                                <Pill tone={st.tone}>{st.label}</Pill>
                                                {c.error && <div className="mt-1.5 text-xs text-dim">{c.error}</div>}
                                            </td>
                                            <td className={cn('px-4 py-2.5 text-[13px] text-dim', c.via === 'url' && 'font-mono')}>
                                                {c.via === 'schedule' ? 'On schedule' : c.via === 'manual' ? 'Run now' : (c.ip ?? '—')}
                                            </td>
                                            <td className="px-4 py-2.5 text-dim">{timeAgo(c.created_at)}</td>
                                            <td className="px-4 py-2.5 text-right">
                                                {c.session_id && (
                                                    <Link to={`/remote?session=${c.session_id}`} className="text-[13px] text-amber-soft hover:underline">
                                                        Open session
                                                    </Link>
                                                )}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </section>
        </div>
    );
}
