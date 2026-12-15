/**
 * Schedules as people read them: cron expressions to and from "weekdays at 09:00", and run
 * times in a schedule's own time zone. No framework imports: Termlab's desktop app uses this
 * file too (apps/desktop imports it from here).
 */

/** Cron days of the week, Monday first (cron counts Sunday as 0). */
export const DAYS = [
    { n: 1, short: 'Mon', long: 'Monday' },
    { n: 2, short: 'Tue', long: 'Tuesday' },
    { n: 3, short: 'Wed', long: 'Wednesday' },
    { n: 4, short: 'Thu', long: 'Thursday' },
    { n: 5, short: 'Fri', long: 'Friday' },
    { n: 6, short: 'Sat', long: 'Saturday' },
    { n: 0, short: 'Sun', long: 'Sunday' },
];
export const ALL_DAYS = DAYS.map((d) => d.n);

export type Mode = 'daily' | 'hourly' | 'custom';

/** What the picker shows for a stored cron expression. */
export type Parsed =
    | { mode: 'daily'; hour: number; minute: number; days: number[] }
    | { mode: 'hourly'; minute: number }
    | { mode: 'custom' };

function parseDays(field: string): number[] | null {
    if (field === '*') return ALL_DAYS;
    if (field === '1-5') return [1, 2, 3, 4, 5];
    if (!/^[0-7](,[0-7])*$/.test(field)) return null;

    return [...new Set(field.split(',').map((d) => Number(d) % 7))];
}

export function parseCron(expr: string): Parsed {
    const f = expr.trim().split(/\s+/);
    if (f.length !== 5) return { mode: 'custom' };
    const [m, h, dom, mon, dow] = f;
    const num = (s: string, max: number) => (/^\d{1,2}$/.test(s) && Number(s) <= max ? Number(s) : null);
    const minute = num(m, 59);
    if (minute === null || dom !== '*' || mon !== '*') return { mode: 'custom' };
    if (h === '*' && dow === '*') return { mode: 'hourly', minute };
    const hour = num(h, 23);
    const days = parseDays(dow);
    if (hour === null || !days) return { mode: 'custom' };

    return { mode: 'daily', hour, minute, days };
}

export function daysField(days: number[]): string {
    const set = new Set(days);
    if (ALL_DAYS.every((d) => set.has(d))) return '*';
    if ([1, 2, 3, 4, 5].every((d) => set.has(d)) && !set.has(6) && !set.has(0)) return '1-5';

    return [...set].sort((a, b) => a - b).join(',');
}

export const pad = (n: number) => String(n).padStart(2, '0');

/** "Weekdays at 09:00", "Every hour at :15", or the cron expression itself. */
export function describeSchedule(expr: string): string {
    const p = parseCron(expr);
    if (p.mode === 'hourly') return `Every hour at :${pad(p.minute)}`;
    if (p.mode === 'custom') return `Cron ${expr}`;
    const at = `${pad(p.hour)}:${pad(p.minute)}`;
    const field = daysField(p.days);
    if (field === '*') return `Every day at ${at}`;
    if (field === '1-5') return `Weekdays at ${at}`;
    if (p.days.length === 2 && p.days.includes(6) && p.days.includes(0)) return `Weekends at ${at}`;
    const names = DAYS.filter((d) => p.days.includes(d.n)).map((d) => (p.days.length === 1 ? d.long : d.short));

    return `${p.days.length === 1 ? 'Every ' : ''}${names.join(', ')} at ${at}`;
}

/** A run time, in the schedule's own time zone: "Tue 16 Dec, 09:00". */
export function formatRun(iso: string, timeZone: string): string {
    try {
        return new Date(iso).toLocaleString(undefined, {
            timeZone,
            weekday: 'short',
            day: 'numeric',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
        });
    } catch {
        return iso;
    }
}

/** "in 5 min", "in 3 h", "in 2 days". */
export function timeUntil(iso: string): string {
    const s = (new Date(iso).getTime() - Date.now()) / 1000;
    if (s < 60) return 'in under a minute';
    if (s < 3600) return `in ${Math.round(s / 60)} min`;
    if (s < 86400) return `in ${Math.round(s / 3600)} h`;
    const days = Math.round(s / 86400);

    return days === 1 ? 'tomorrow' : `in ${days} days`;
}

export function browserTimeZone(): string {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
        return 'UTC';
    }
}

export function timeZones(current: string): string[] {
    let list: string[] = [];
    try {
        list = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
    } catch {
        // Older browsers: the current zone and UTC only.
    }

    return [...new Set([current, 'UTC', ...list])].sort((a, b) => (a === 'UTC' ? -1 : b === 'UTC' ? 1 : a.localeCompare(b)));
}
