import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AgentLogo } from '@/components/el/agent';
import { Icon } from '@/layouts/nav';
import { agentId, formatMemory } from '@/lib/format';
import { useLive } from '@/live/LiveProvider';
import type { MachineSystem, RemoteSession } from '@/types';

// The system monitor, as in the desktop app's top bar (SystemChip.tsx): a computer's CPU,
// memory and GPU. Its panel has their last two minutes as charts, and what each session
// accounts for. Termlab measures while a page shows it, every 2 seconds.

/** How often Termlab sends a reading (SYSTEM_TICK in termlabd's remote.rs). */
const TICK_MS = 2000;
/** How far back the charts go. */
const HISTORY_MS = 2 * 60_000;
/** Readings further apart than this (the page was hidden) aren't joined by a line. */
const GAP_MS = 4 * TICK_MS;

type Sample = { at: number; cpu: number; memory: number; gpu: number | null };

/** Later than for plan limits: a computer is normally well into its memory. */
function level(percent: number): 'ok' | 'warn' | 'full' {
    return percent >= 97 ? 'full' : percent >= 90 ? 'warn' : 'ok';
}

/**
 * The chip for one machine: the chosen one, or under All machines `prefer` (the open
 * session's) or else the first one online that reports. Hidden until there are readings, so
 * for Termlabs before 0.2.30 too.
 */
export function SystemChip({ machineId, prefer, onOpen }: { machineId: number | 'all'; prefer?: number; onOpen: (s: RemoteSession) => void }) {
    const live = useLive();
    const [open, setOpen] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    const { showMonitor } = live;

    useEffect(() => showMonitor(), [showMonitor]);

    useEffect(() => {
        if (!open) return;
        const onDown = (e: PointerEvent) => {
            if (!root.current?.contains(e.target as Node)) setOpen(false);
        };
        const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
        window.addEventListener('pointerdown', onDown);
        window.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener('pointerdown', onDown);
            window.removeEventListener('keydown', onKey);
        };
    }, [open]);

    const reporting = (id: number) => live.machines.find((m) => m.id === id)?.online && (live.system[id]?.history.length ?? 0) > 0;
    const id =
        machineId !== 'all'
            ? reporting(machineId)
                ? machineId
                : null
            : prefer !== undefined && reporting(prefer)
              ? prefer
              : (live.machines.find((m) => reporting(m.id))?.id ?? null);
    const stats = id !== null ? live.system[id] : undefined;
    if (id === null || !stats) return null;
    const machine = live.machines.find((m) => m.id === id)!;
    const history = stats.history.map((s) => ({
        at: s.at,
        cpu: s.cpuPercent,
        memory: stats.memoryTotal > 0 ? (s.memoryUsed / stats.memoryTotal) * 100 : 0,
        gpu: s.gpuPercent,
    }));
    const latest = history[history.length - 1]!;

    return (
        <div className="usage" ref={root}>
            <button
                type="button"
                className={`hchip usage-chip system-chip ${level(Math.max(latest.cpu, latest.memory, latest.gpu ?? 0))}`}
                aria-expanded={open}
                aria-haspopup="true"
                aria-label={`System monitor of ${machine.name}`}
                title={`System monitor: ${machine.name}`}
                onClick={() => setOpen((o) => !o)}
            >
                <Icon name="activity" size={14} />
                <Figure name="CPU" percent={latest.cpu} />
                <Figure name="Mem" percent={latest.memory} />
                {latest.gpu !== null && <Figure name="GPU" percent={latest.gpu} />}
            </button>
            {open && (
                <div className="usage-panel system-panel" role="group" aria-label="System monitor">
                    <Charts machine={machine.name} history={history} latest={latest} memoryTotal={stats.memoryTotal} />
                    {stats.sessions && (
                        <SessionList
                            shares={stats.sessions}
                            sessions={live.sessions}
                            onPick={(s) => {
                                setOpen(false);
                                onOpen(s);
                            }}
                        />
                    )}
                </div>
            )}
        </div>
    );
}

function Figure({ name, percent }: { name: string; percent: number }) {
    return (
        <span className="system-chip-part">
            {name} <strong className={level(percent)}>{Math.round(percent)}%</strong>
        </span>
    );
}

/** The charts share one time axis: pointing at one reads all of them at that moment. */
function Charts({ machine, history, latest, memoryTotal }: { machine: string; history: Sample[]; latest: Sample; memoryTotal: number }) {
    // Where the pointer is, from 0 (the oldest moment shown) to 1 (the newest).
    const [pointer, setPointer] = useState<number | null>(null);
    const x = (s: Sample) => 1 - (latest.at - s.at) / HISTORY_MS;
    const nearest = pointer === null ? null : history.reduce((a, b) => (Math.abs(x(b) - pointer) < Math.abs(x(a) - pointer) ? b : a));
    const picked = nearest === latest ? null : nearest;
    const shown = picked ?? latest;
    const chart = { history, x, picked, onPoint: setPointer };

    return (
        <>
            <div className="usage-panel-head">
                <strong className="truncate">System monitor · {machine}</strong>
                <span className="shrink-0 text-xs text-faint">{picked ? agoText(latest.at - picked.at) : 'Now'}</span>
            </div>
            <div className="system-charts">
                <Chart {...chart} name="CPU" value={(s) => s.cpu} />
                <Chart
                    {...chart}
                    name="Memory"
                    value={(s) => s.memory}
                    detail={`${formatMemory((shown.memory / 100) * memoryTotal)} of ${formatMemory(memoryTotal)}`}
                />
                {latest.gpu !== null && <Chart {...chart} name="GPU" value={(s) => s.gpu} />}
                <div className="system-axis" aria-hidden="true">
                    <span>{HISTORY_MS / 60_000} min ago</span>
                    <span>Now</span>
                </div>
            </div>
        </>
    );
}

/** "45 s ago", "2 min 5 s ago". */
function agoText(ms: number): string {
    const seconds = Math.round(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    return `${minutes > 0 ? `${minutes} min ` : ''}${seconds % 60} s ago`;
}

/**
 * Slides a chart from where it was before the newest reading to where it is with it, over
 * the time until the next one, as in the app.
 */
function useSlide(newestAt: number) {
    const layer = useRef<HTMLDivElement>(null);
    const previousAt = useRef(newestAt);
    useLayoutEffect(() => {
        const step = newestAt - previousAt.current;
        previousAt.current = newestAt;
        if (step <= 0 || step > GAP_MS || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const slide = layer.current?.animate([{ transform: `translateX(${(step / HISTORY_MS) * 100}%)` }, { transform: 'translateX(0)' }], {
            duration: TICK_MS,
            easing: 'linear',
        });
        return () => slide?.cancel();
    }, [newestAt]);
    return layer;
}

function Chart({
    name,
    detail,
    history,
    value,
    x,
    picked,
    onPoint,
}: {
    name: string;
    detail?: string;
    history: Sample[];
    value: (s: Sample) => number | null;
    x: (s: Sample) => number;
    picked: Sample | null;
    onPoint: (x: number | null) => void;
}) {
    const points = history.flatMap((s) => {
        const percent = value(s);
        return percent === null ? [] : [{ at: s.at, x: x(s) * 100, y: 100 - Math.min(100, Math.max(0, percent)) }];
    });
    const runs: (typeof points)[] = [];
    points.forEach((p, i) => {
        const previous = points[i - 1];
        if (previous && p.at - previous.at <= GAP_MS) runs[runs.length - 1]!.push(p);
        else runs.push([p]);
    });
    const line = (run: typeof points) => run.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join('');

    const newest = history[history.length - 1]!;
    const percent = value(picked ?? newest);
    const live = value(newest);
    const highest = Math.round(100 - Math.min(100, ...points.map((p) => p.y)));
    const layer = useSlide(newest.at);

    return (
        <div className="system-chart">
            <div className="usage-window-head">
                <span>{name}</span>
                <span className="usage-percent">
                    {detail && <span className="text-faint">{detail} · </span>}
                    {percent === null ? '–' : <strong className={level(percent)}>{Math.round(percent)}%</strong>}
                </span>
            </div>
            <div
                className="system-plot"
                role="img"
                aria-label={`${name}, last ${HISTORY_MS / 60_000} minutes: highest ${highest}%`}
                onPointerMove={(e) => {
                    const box = e.currentTarget.getBoundingClientRect();
                    onPoint((e.clientX - box.left) / box.width);
                }}
                onPointerLeave={() => onPoint(null)}
            >
                <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                    <line className="system-grid" x1="0" x2="100" y1="50" y2="50" />
                </svg>
                <div className="system-clip">
                    <div className="system-layer" ref={layer}>
                        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                            {runs.map((run) => (
                                <g key={run[0]!.at}>
                                    <path className="system-area" d={`${line(run)}L${run[run.length - 1]!.x} 100L${run[0]!.x} 100Z`} />
                                    <path className="system-line" d={line(run)} />
                                </g>
                            ))}
                        </svg>
                        {picked && <span className="system-crosshair" style={{ left: `${x(picked) * 100}%` }} />}
                        {picked && percent !== null && <span className="system-marker" style={{ left: `${x(picked) * 100}%`, top: `${100 - Math.min(100, percent)}%` }} />}
                    </div>
                </div>
                {!picked && live !== null && (
                    <div className="system-live" style={{ transform: `translateY(${100 - Math.min(100, live)}%)` }}>
                        <span className="system-marker" style={{ left: '100%', top: 0 }} />
                    </div>
                )}
            </div>
        </div>
    );
}

function SessionList({
    shares,
    sessions,
    onPick,
}: {
    shares: NonNullable<MachineSystem['sessions']>;
    sessions: RemoteSession[];
    onPick: (s: RemoteSession) => void;
}) {
    // Most memory first: unlike CPU that hardly changes, so rows stay put under the pointer.
    const rows = shares
        .flatMap((u) => {
            const session = sessions.find((s) => s.id === u.id);
            return session ? [{ ...u, session }] : [];
        })
        .sort((a, b) => b.memory - a.memory);
    if (rows.length === 0) return null;

    return (
        <div className="system-sessions">
            <div className="system-row system-row-head">
                <span>Sessions</span>
                <span>CPU</span>
                <span>Memory</span>
            </div>
            {rows.map(({ session, cpuPercent, memory, processes }) => (
                <button
                    key={session.id}
                    type="button"
                    className="system-row"
                    title={`${session.title}: ${processes} process${processes === 1 ? '' : 'es'}`}
                    onClick={() => onPick(session)}
                >
                    <span className="system-row-name">
                        <AgentLogo agent={agentId(session.agent)} size={13} />
                        <span>{session.title}</span>
                    </span>
                    <span>{cpuPercent > 0 && cpuPercent < 1 ? '<1' : Math.round(cpuPercent)}%</span>
                    <span>{formatMemory(memory)}</span>
                </button>
            ))}
        </div>
    );
}
