// Ticking several sessions in the sidebar, to stop or remove them in one go.
//
// "Picked" here, because "selected" already means the session that is open in the active pane.

/** Ticks a session, or unticks it when it was ticked. */
export function togglePick(picked: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(picked);
  if (!next.delete(id)) next.add(id);
  return next;
}

/**
 * The rows from `from` to `to` as listed, both included, whichever comes first (Shift+click).
 * Only `to` when there is nothing to start from, or the start is no longer listed.
 */
export function pickRange(listed: readonly string[], from: string | null, to: string): string[] {
  const b = listed.indexOf(to);
  if (b === -1) return [];
  const a = from === null ? -1 : listed.indexOf(from);
  if (a === -1) return [to];
  return listed.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/**
 * Without the sessions that are no longer listed (removed, filtered out, in a folder that was
 * collapsed): what an action applies to is always what is ticked on screen. The same set
 * when nothing was dropped.
 */
export function prunePicks(picked: ReadonlySet<string>, listed: readonly string[]): ReadonlySet<string> {
  if (picked.size === 0) return picked;
  const there = new Set(listed);
  const kept = [...picked].filter((id) => there.has(id));
  return kept.length === picked.size ? picked : new Set(kept);
}

/** "1 session", "3 sessions". */
export function countSessions(n: number): string {
  return `${n} session${n === 1 ? "" : "s"}`;
}

/** What a bulk action did, as one line; `failed` is how many of them didn't work. */
export function bulkOutcome(done: string, total: number, failed: number, firstError?: string): string {
  if (failed === 0) return `${done} ${countSessions(total)}`;
  const why = firstError ? `: ${firstError}` : "";
  if (failed === total) return `${countSessions(total)} couldn't be ${done.toLowerCase()}${why}`;
  return `${done} ${total - failed} of ${countSessions(total)}; ${failed} couldn't be${why}`;
}
