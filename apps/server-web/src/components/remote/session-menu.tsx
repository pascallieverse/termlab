import { useCallback, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Button } from '@/components/el/button';
import { useContextMenu, type MenuItem } from '@/components/el/context-menu';
import { Dialog } from '@/components/el/dialog';
import { useToast } from '@/components/el/toast';
import { useLive } from '@/live/LiveProvider';
import { agentName } from '@/lib/format';
import type { RemoteSession } from '@/types';

type Confirm = { title: string; body: string; action: string; run: () => void };

/** "1 session", "3 sessions". */
export function countSessions(n: number): string {
    return `${n} session${n === 1 ? '' : 's'}`;
}

/** Where sessions can be ticked for a bulk action (the sidebar): ticks this one. */
type PickOpts = { picking: boolean; onPick: () => void };

/** Whether its process runs; from older Termlabs (no `live`), guessed from the status. */
export function isLive(s: RemoteSession): boolean {
    return s.live ?? !(s.status === 'done' || s.status === 'error');
}

/**
 * The sessions' right-click menu, as in the desktop app (sessionMenu.ts), with what can be done
 * from afar: no panes, labels, hand-off or local terminal. Returns the handler for a session's
 * `onContextMenu` and the menu and its dialogs to render.
 */
export function useSessionMenu(open: (s: RemoteSession) => void) {
    const live = useLive();
    const toast = useToast();
    const menu = useContextMenu();
    const [renaming, setRenaming] = useState<RemoteSession | null>(null);
    const [title, setTitle] = useState('');
    const [confirm, setConfirm] = useState<Confirm | null>(null);

    const online = (s: RemoteSession) => live.machines.find((x) => x.id === s.machine_id)?.online ?? false;
    /** The ones that can be acted on: machine online, nothing already in flight. */
    const actionable = (list: RemoteSession[]) => list.filter((s) => online(s) && !live.pending[s.id]);

    /** Runs `action` on each, then says how it went (failures already have their own toast). */
    const bulk = async (done: string, list: RemoteSession[], action: 'stop' | 'remove', label: string) => {
        const ok = await Promise.all(list.map((s) => live.act(s, action, {}, label)));
        const failed = ok.filter((x) => !x).length;
        if (failed === 0) toast.success(`${done} ${countSessions(list.length)}`);
        else if (failed < list.length) toast.info(`${done} ${list.length - failed} of ${countSessions(list.length)}`);
    };

    /** Stops the running ones among `list`; asks first when some of them are mid-turn. */
    const stopMany = (list: RemoteSession[]) => {
        const targets = actionable(list).filter(isLive);
        if (targets.length === 0) return;
        const stop = () => void bulk('Stopped', targets, 'stop', 'Stopping…');
        const busy = targets.filter((s) => s.status === 'running').length;
        if (busy === 0) return stop();
        const who = busy === targets.length ? (busy === 1 ? 'It is' : 'They are') : `${busy} of them ${busy === 1 ? 'is' : 'are'}`;
        setConfirm({
            title: `Stop ${countSessions(targets.length)}?`,
            body: `${who} working right now, and work in progress stops. The conversations stay in Termlab and can be resumed.`,
            action: targets.length === 1 ? 'Stop session' : 'Stop sessions',
            run: stop,
        });
    };

    /** Removes `list` from Termlab after asking, stopping the ones that still run. */
    const removeMany = (list: RemoteSession[], onDone?: () => void) => {
        // Removing needs a Termlab that reports `live` (0.2.30 or later).
        const targets = actionable(list).filter((s) => s.live != null);
        if (targets.length === 0) return;
        const running = targets.filter(isLive).length;
        const one = targets.length === 1;
        const still =
            running === 0
                ? ''
                : ` ${running === targets.length ? (one ? 'It is' : 'They are') : `${running} of them ${running === 1 ? 'is' : 'are'}`} still running and will be stopped.`;
        setConfirm({
            title: running > 0 ? `Stop and remove ${countSessions(targets.length)}?` : `Remove ${countSessions(targets.length)} from Termlab?`,
            body: `This removes ${one ? 'it' : 'them'} from Termlab, including the saved terminal output.${still} The agents' own histories are kept.`,
            action: running > 0 ? 'Stop and remove' : 'Remove',
            run: () => {
                void bulk('Removed', targets, 'remove', 'Removing…');
                onDone?.();
            },
        });
    };

    /** What the bulk buttons can do for `list`: how many can be stopped, and removed. */
    const reach = (list: RemoteSession[]) => {
        const can = actionable(list);

        return { stop: can.filter(isLive).length, remove: can.filter((s) => s.live != null).length, running: can.filter(isLive).length };
    };

    /** Right-click menu for the ticked sessions. */
    const selectionItems = (list: RemoteSession[], clear: () => void): MenuItem[] => {
        const r = reach(list);
        const skipped = list.length - r.remove;

        return [
            {
                label: r.stop > 0 ? `Stop ${countSessions(r.stop)}` : 'Stop sessions',
                danger: true,
                disabled: r.stop === 0,
                hint: r.stop === 0 ? 'None of them are running' : r.stop < list.length ? 'The ones that are running' : undefined,
                onSelect: () => stopMany(list),
            },
            {
                label: `${r.running > 0 ? 'Stop and remove' : 'Remove'} ${countSessions(r.remove)} from Termlab…`,
                danger: true,
                disabled: r.remove === 0,
                hint:
                    skipped > 0
                        ? `${skipped} can't be: offline, busy or on a Termlab before 0.2.30`
                        : "Removes them from Termlab; the agents' own histories are kept",
                onSelect: () => removeMany(list, clear),
            },
            'separator',
            { label: 'Clear selection', shortcut: 'Esc', onSelect: clear },
        ];
    };

    const items = (s: RemoteSession, pick?: PickOpts): MenuItem[] => {
        const m = live.machines.find((x) => x.id === s.machine_id);
        const offline = m?.online ? undefined : `${s.machine} is offline`;
        // Rename, resume, fork, restart and remove need a Termlab that reports `live`.
        const tooOld = s.live == null ? `Needs Termlab 0.2.30 or later on ${s.machine}` : undefined;
        const newer = offline ?? tooOld;
        const name = agentName(s.agent);
        const running = isLive(s);
        const busy = !!live.pending[s.id];
        const shell = s.agent === 'shell';

        const out: MenuItem[] = [
            { label: 'Open', onSelect: () => open(s) },
            ...(pick
                ? [
                      {
                          label: pick.picking ? 'Add to selection' : 'Select',
                          shortcut: /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘-click' : 'Ctrl+click',
                          hint: 'To stop or remove several sessions at once',
                          onSelect: pick.onPick,
                      },
                  ]
                : []),
            {
                label: 'Rename…',
                disabled: !!newer,
                hint: newer,
                onSelect: () => {
                    setTitle(s.title);
                    setRenaming(s);
                },
            },
            {
                label: s.on_hold ? 'Take off hold' : 'Put on hold',
                disabled: !!offline,
                hint: offline ?? (s.on_hold ? 'Show it with the other sessions again' : 'Move to On hold; the process keeps running'),
                onSelect: () => void live.act(s, s.on_hold ? 'unhold' : 'hold', {}, s.on_hold ? 'Taking off hold…' : 'Putting on hold…'),
            },
            'separator',
        ];
        if (!running) {
            const no = newer ?? (s.can_resume ? undefined : `${name}'s session id isn't known, or ${name} can't resume`);
            out.push({
                label: shell ? 'Reopen terminal' : 'Resume here',
                disabled: !!no || busy,
                hint: no,
                onSelect: () => void live.act(s, 'restart', {}, 'Resuming…'),
            });
        }
        const noFork = newer ?? (s.can_fork ? undefined : `${name} can't fork this session`);
        out.push(
            {
                label: 'Fork session',
                disabled: !!noFork,
                hint: noFork ?? 'A new session on a branch of this conversation',
                onSelect: () => void live.act(s, 'fork', {}, 'Forking…'),
            },
            'separator',
        );
        if (running) {
            const no = newer ?? (s.can_resume && !shell ? undefined : 'The conversation must be resumable before restarting');
            out.push(
                {
                    label: 'Restart session',
                    disabled: !!no || busy,
                    hint: no ?? 'Stops the current process and resumes this conversation; interrupts any work in progress',
                    onSelect: () => void live.act(s, 'restart', {}, 'Restarting…'),
                },
                {
                    label: 'Stop session',
                    danger: true,
                    disabled: !!offline || busy,
                    hint: offline,
                    onSelect: () => {
                        const stop = () => void live.act(s, 'stop', {}, 'Stopping…');
                        if (s.status !== 'running') return stop();
                        setConfirm({
                            title: 'Stop this session?',
                            body: `${name} is working right now, and work in progress stops. The conversation stays in Termlab and can be resumed.`,
                            action: 'Stop session',
                            run: stop,
                        });
                    },
                },
            );
        }
        out.push({
            label: running ? 'Stop and remove from Termlab' : 'Remove from Termlab',
            danger: true,
            disabled: !!newer || busy,
            hint: newer ?? `Removes it from Termlab; ${name}'s own history is kept`,
            onSelect: () =>
                setConfirm({
                    title: running ? 'Stop and remove this session?' : 'Remove this session from Termlab?',
                    body: `This removes “${s.title}” from Termlab on ${s.machine}, including the saved terminal output.${running ? ' It is still running and will be stopped.' : ''} ${name}'s own history is kept.`,
                    action: running ? 'Stop and remove' : 'Remove',
                    run: () => void live.act(s, 'remove', {}, 'Removing…'),
                }),
        });

        return out;
    };

    const onContextMenu = (s: RemoteSession, pick?: PickOpts) => (e: ReactMouseEvent) => menu.open(e, s.title, items(s, pick));
    const onSelectionMenu = (list: RemoteSession[], clear: () => void) => (e: ReactMouseEvent) =>
        menu.open(e, `${countSessions(list.length)} selected`, selectionItems(list, clear));

    const closeRename = useCallback(() => setRenaming(null), []);
    const closeConfirm = useCallback(() => setConfirm(null), []);
    const saveRename = () => {
        const t = title.trim();
        if (renaming && t && t !== renaming.title) {
            void live.act(renaming, 'rename', { title: t }, 'Renaming…');
        }
        setRenaming(null);
    };

    const element = (
        <>
            {menu.element}
            <Dialog
                open={renaming !== null}
                onClose={closeRename}
                title="Rename session"
                footer={
                    <>
                        <div className="flex-1" />
                        <Button variant="ghost" onClick={closeRename}>
                            Cancel
                        </Button>
                        <Button variant="primary" type="submit" form="rename-session" disabled={!title.trim()}>
                            Rename
                        </Button>
                    </>
                }
            >
                <form
                    id="rename-session"
                    onSubmit={(e) => {
                        e.preventDefault();
                        saveRename();
                    }}
                >
                    <label className="flex flex-col gap-1.5">
                        <span className="text-xs text-dim">Name</span>
                        <input
                            data-autofocus
                            className="min-h-11 w-full rounded-[9px] border border-line-strong bg-bg px-3 text-ink"
                            value={title}
                            maxLength={300}
                            onChange={(e) => setTitle(e.target.value)}
                            onFocus={(e) => e.currentTarget.select()}
                        />
                    </label>
                </form>
            </Dialog>
            <Dialog
                open={confirm !== null}
                onClose={closeConfirm}
                title={confirm?.title}
                footer={
                    <>
                        <div className="flex-1" />
                        <Button variant="ghost" onClick={closeConfirm}>
                            Cancel
                        </Button>
                        <Button
                            variant="danger"
                            onClick={() => {
                                confirm?.run();
                                setConfirm(null);
                            }}
                        >
                            {confirm?.action}
                        </Button>
                    </>
                }
            >
                <p className="m-0 text-[13px] leading-relaxed text-dim">{confirm?.body}</p>
            </Dialog>
        </>
    );

    return { onContextMenu, onSelectionMenu, stopMany, removeMany, reach, element };
}
