import { useCallback, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Button } from '@/components/el/button';
import { useContextMenu, type MenuItem } from '@/components/el/context-menu';
import { Dialog } from '@/components/el/dialog';
import { useLive } from '@/live/LiveProvider';
import { agentName } from '@/lib/format';
import type { RemoteSession } from '@/types';

type Confirm = { title: string; body: string; action: string; run: () => void };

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
    const menu = useContextMenu();
    const [renaming, setRenaming] = useState<RemoteSession | null>(null);
    const [title, setTitle] = useState('');
    const [confirm, setConfirm] = useState<Confirm | null>(null);

    const items = (s: RemoteSession): MenuItem[] => {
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

    const onContextMenu = (s: RemoteSession) => (e: ReactMouseEvent) => menu.open(e, s.title, items(s));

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

    return { onContextMenu, element };
}
