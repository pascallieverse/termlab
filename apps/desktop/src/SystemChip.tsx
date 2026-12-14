import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatMemory } from "./agents";
import { AgentLogo } from "./AgentLogo";
import { api, type SystemSample, type SystemStats } from "./api";
import { useStore } from "./store";
import { Icon } from "./ui";

// The system monitor, in the top bar: the computer's CPU, memory and GPU. Its panel has
// their last few minutes as charts, and what each session accounts for (its agent and
// everything that started, e.g. a dev server).

const POLL_MS = 3000;
/** While the panel is open, so its charts keep moving. */
const OPEN_POLL_MS = 1000;
/** How far back the charts go. */
const HISTORY_MS = 2 * 60_000;
/** Readings further apart than this (the computer was asleep) aren't joined by a line. */
const GAP_MS = 4 * POLL_MS;

interface Sample {
  at: number;
  cpu: number;
  memory: number;
  gpu: number | null;
}

function sampleOf(s: SystemSample, memoryTotal: number): Sample {
  const memory = memoryTotal > 0 ? (s.memoryUsed / memoryTotal) * 100 : 0;
  return { at: s.at, cpu: s.cpuPercent, memory, gpu: s.gpuPercent };
}

/** Later than for plan limits: a computer is normally well into its memory. */
function level(percent: number): "ok" | "warn" | "full" {
  return percent >= 97 ? "full" : percent >= 90 ? "warn" : "ok";
}

export function SystemChip() {
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api.systemMonitor(true).catch(() => {});
    return () => void api.systemMonitor(false).catch(() => {});
  }, []);

  // One reading at a time, and none while the window can't be seen: the app goes on
  // measuring by itself then, and the next answer here has what was missed.
  useEffect(() => {
    let stopped = false;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      if (stopped || reading || document.hidden) return;
      clearTimeout(timer);
      reading = true;
      const started = Date.now();
      try {
        const next = await api.systemStats(open);
        if (!stopped) setStats(next);
      } catch {
        // Tried again below; the last figures stay.
      }
      reading = false;
      // Counted from the start of this reading, for an even pace.
      if (!stopped) timer = setTimeout(read, Math.max(0, (open ? OPEN_POLL_MS : POLL_MS) - (Date.now() - started)));
    };
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!stats) return null;
  const history = stats.history.map((s) => sampleOf(s, stats.memoryTotal));
  const latest = history[history.length - 1];
  if (!latest) return null;

  return (
    <div className="usage" ref={root}>
      <button
        className={`hchip usage-chip system-chip ${level(Math.max(latest.cpu, latest.memory, latest.gpu ?? 0))}`}
        aria-expanded={open}
        aria-haspopup="true"
        title="System monitor"
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="activity" />
        <Figure name="CPU" percent={latest.cpu} />
        <Figure name="Mem" percent={latest.memory} />
        {latest.gpu !== null && <Figure name="GPU" percent={latest.gpu} />}
      </button>
      {open && (
        <div className="usage-panel" role="group" aria-label="System monitor">
          <Charts history={history} latest={latest} memoryTotal={stats.memoryTotal} />
          {stats.sessions && <SessionList usage={stats.sessions} onPick={() => setOpen(false)} />}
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
function Charts({ history, latest, memoryTotal }: { history: Sample[]; latest: Sample; memoryTotal: number }) {
  // Where the pointer is, from 0 (the oldest moment shown) to 1 (the newest).
  const [pointer, setPointer] = useState<number | null>(null);
  const x = (s: Sample) => 1 - (latest.at - s.at) / HISTORY_MS;
  const nearest =
    pointer === null ? null : history.reduce((a, b) => (Math.abs(x(b) - pointer) < Math.abs(x(a) - pointer) ? b : a));
  const picked = nearest === latest ? null : nearest;
  const shown = picked ?? latest;
  const chart = { history, x, picked, onPoint: setPointer };

  return (
    <>
      <div className="usage-panel-head">
        <strong>System monitor</strong>
        <span className="faint small">{picked ? agoText(latest.at - picked.at) : "Now"}</span>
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
  return `${minutes > 0 ? `${minutes} min ` : ""}${seconds % 60} s ago`;
}

/**
 * Slides a chart from where it was before the newest reading to where it is with it, over
 * the time until the next one. The newest reading starts just outside the right edge, and
 * the dot there goes up or down with the line as it comes in (see .system-live).
 */
function useSlide(newestAt: number) {
  const layer = useRef<HTMLDivElement>(null);
  const previousAt = useRef(newestAt);
  useLayoutEffect(() => {
    const step = newestAt - previousAt.current;
    previousAt.current = newestAt;
    if (step <= 0 || step > GAP_MS || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const slide = layer.current?.animate(
      [{ transform: `translateX(${(step / HISTORY_MS) * 100}%)` }, { transform: "translateX(0)" }],
      { duration: OPEN_POLL_MS, easing: "linear" },
    );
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
  const line = (run: typeof points) => run.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join("");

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
          {detail && <span className="faint">{detail} · </span>}
          {percent === null ? "–" : <strong className={level(percent)}>{Math.round(percent)}%</strong>}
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
            {picked && percent !== null && (
              <span
                className="system-marker"
                style={{ left: `${x(picked) * 100}%`, top: `${100 - Math.min(100, percent)}%` }}
              />
            )}
          </div>
        </div>
        {!picked && live !== null && (
          <div className="system-live" style={{ transform: `translateY(${100 - Math.min(100, live)}%)` }}>
            <span className="system-marker" style={{ left: "100%", top: 0 }} />
          </div>
        )}
      </div>
    </div>
  );
}

function SessionList({ usage, onPick }: { usage: NonNullable<SystemStats["sessions"]>; onPick: () => void }) {
  const store = useStore();
  // Most memory first: unlike CPU that hardly changes, so rows stay put under the pointer.
  const rows = usage
    .flatMap((u) => {
      const session = store.sessions.find((s) => s.id === u.id);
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
          className="system-row"
          title={`${session.title}: ${processes} process${processes === 1 ? "" : "es"}`}
          onClick={() => {
            store.select(session.id, { view: "focus" });
            onPick();
          }}
        >
          <span className="system-row-name">
            <AgentLogo agent={session.agent} size={13} />
            <span>{session.title}</span>
          </span>
          <span>{cpuPercent > 0 && cpuPercent < 1 ? "<1" : Math.round(cpuPercent)}%</span>
          <span>{formatMemory(memory)}</span>
        </button>
      ))}
    </div>
  );
}
