import { useEffect, useMemo, useState } from 'react';
import { Segmented } from '@/components/el/segmented';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/utils';
import { DAYS, daysField, formatRun, pad, parseCron, timeZones, type Mode } from '@/shared/schedules';
import { Field, inputClass, selectClass } from './webhook-ui';

export { browserTimeZone, describeSchedule, formatRun, timeUntil } from '@/shared/schedules';

/**
 * When a schedule runs: every day (or some days) at a time, every hour, or any cron
 * expression, in a time zone. Shows the next runs as the server works them out.
 */
export function SchedulePicker({
    schedule,
    timezone,
    onChange,
}: {
    schedule: string;
    timezone: string;
    onChange: (schedule: string, timezone: string) => void;
}) {
    const initial = useMemo(() => parseCron(schedule), []); // eslint-disable-line react-hooks/exhaustive-deps
    const [mode, setMode] = useState<Mode>(initial.mode);
    const [time, setTime] = useState(initial.mode === 'daily' ? `${pad(initial.hour)}:${pad(initial.minute)}` : '09:00');
    const [days, setDays] = useState<number[]>(initial.mode === 'daily' ? initial.days : [1, 2, 3, 4, 5]);
    const [minute, setMinute] = useState(initial.mode === 'hourly' ? initial.minute : 0);
    const [custom, setCustom] = useState(initial.mode === 'custom' ? schedule : '0 9 * * 1-5');
    const zones = useMemo(() => timeZones(timezone), [timezone]);

    function cronFor(m: Mode, t = time, d = days, min = minute, c = custom): string {
        if (m === 'hourly') return `${min} * * * *`;
        if (m === 'custom') return c;
        const [h, mm] = t.split(':').map(Number);

        return `${mm || 0} ${h || 0} * * ${daysField(d)}`;
    }

    // Keeps the form's value in step when the picker's own state changes.
    const emit = (next: string, tz = timezone) => onChange(next, tz);

    const [runs, setRuns] = useState<string[]>([]);
    const [problem, setProblem] = useState<string | null>(null);
    useEffect(() => {
        const t = window.setTimeout(async () => {
            try {
                const data = await api.post<{ next_runs: string[] }>('/api/schedules/preview', { schedule, timezone });
                setRuns(data.next_runs);
                setProblem(null);
            } catch (e) {
                setRuns([]);
                setProblem(errorMessage(e, 'Could not check the schedule.'));
            }
        }, 300);

        return () => window.clearTimeout(t);
    }, [schedule, timezone]);

    return (
        <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
            <legend className="pb-2 text-sm font-medium">When it runs</legend>
            <Segmented<Mode>
                label="How often"
                options={[
                    { value: 'daily', label: 'On days' },
                    { value: 'hourly', label: 'Every hour' },
                    { value: 'custom', label: 'Cron' },
                ]}
                value={mode}
                onChange={(m) => {
                    setMode(m);
                    // Cron starts from what the other modes made, so it's easy to adjust.
                    const next = m === 'custom' && mode !== 'custom' ? cronFor(mode) : cronFor(m);
                    if (m === 'custom') setCustom(next);
                    emit(next);
                }}
                className="self-start"
            />
            {mode === 'daily' && (
                <div className="flex flex-wrap items-end gap-4">
                    <div className="flex flex-col gap-1.5">
                        <span id="schedule-days" className="text-sm font-medium">
                            Days
                        </span>
                        <div role="group" aria-labelledby="schedule-days" className="flex flex-wrap gap-1">
                            {DAYS.map((d) => {
                                const on = days.includes(d.n);

                                return (
                                    <button
                                        key={d.n}
                                        type="button"
                                        aria-pressed={on}
                                        aria-label={d.long}
                                        onClick={() => {
                                            const next = on ? days.filter((x) => x !== d.n) : [...days, d.n];
                                            // At least one day.
                                            if (next.length === 0) return;
                                            setDays(next);
                                            emit(cronFor('daily', time, next));
                                        }}
                                        className={cn(
                                            'min-h-9 min-w-11 cursor-pointer rounded-lg border px-2 text-[13px]',
                                            on ? 'border-amber-line bg-raised text-ink' : 'border-line bg-transparent text-dim hover:text-ink',
                                        )}
                                    >
                                        {d.short}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                    <Field id="schedule-time" label="At">
                        <input
                            id="schedule-time"
                            type="time"
                            required
                            value={time}
                            onChange={(e) => {
                                setTime(e.target.value);
                                if (e.target.value) emit(cronFor('daily', e.target.value));
                            }}
                            className={cn(inputClass, 'w-[130px]')}
                        />
                    </Field>
                </div>
            )}
            {mode === 'hourly' && (
                <Field id="schedule-minute" label="Minutes past the hour">
                    <input
                        id="schedule-minute"
                        type="number"
                        min={0}
                        max={59}
                        value={minute}
                        onChange={(e) => {
                            const n = Math.min(59, Math.max(0, Math.floor(Number(e.target.value) || 0)));
                            setMinute(n);
                            emit(cronFor('hourly', time, days, n));
                        }}
                        className={cn(inputClass, 'w-[100px]')}
                    />
                </Field>
            )}
            {mode === 'custom' && (
                <Field
                    id="schedule-cron"
                    label="Cron expression"
                    hint="Minute, hour, day of the month, month, day of the week: 30 7 * * 1 is Mondays at 07:30, 0 */4 * * * every 4 hours. Runs must be at least 5 minutes apart."
                >
                    <input
                        id="schedule-cron"
                        value={custom}
                        onChange={(e) => {
                            setCustom(e.target.value);
                            emit(e.target.value);
                        }}
                        spellCheck={false}
                        className={cn(inputClass, 'max-w-[320px] font-mono text-sm')}
                    />
                </Field>
            )}
            <Field id="schedule-tz" label="Time zone">
                <select id="schedule-tz" value={timezone} onChange={(e) => emit(schedule, e.target.value)} className={cn(selectClass, 'max-w-[320px]')}>
                    {zones.map((z) => (
                        <option key={z} value={z}>
                            {z.replaceAll('_', ' ')}
                        </option>
                    ))}
                </select>
            </Field>
            <div aria-live="polite" className="text-[13px]">
                {problem ? (
                    <span className="text-bad">{problem}</span>
                ) : runs.length > 0 ? (
                    <span className="text-dim">
                        Next: {runs.slice(0, 3).map((r) => formatRun(r, timezone)).join(' · ')}
                    </span>
                ) : null}
            </div>
        </fieldset>
    );
}
