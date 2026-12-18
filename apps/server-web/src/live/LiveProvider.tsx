import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import { api, errorMessage } from '@/lib/api';
import { useToast } from '@/components/el/toast';
import type { ApprovalChoice, Machine, MachineProjects, MachineSystem, PlanUsage, ProjectNotes, RemoteSession, SessionShare, StartSessionRequest, SystemSample, Updates } from '@/types';

export type Connection = 'connecting' | 'connected' | 'reconnecting';

/** What a terminal view receives for its session. */
export type TerminalEvent =
    | { type: 'output'; data: string; snapshot: boolean; cols: number | null; rows: number | null }
    | { type: 'watch'; live: boolean };

type TerminalListener = (event: TerminalEvent) => void;

type ServerMessage =
    | { type: 'session.updated'; session: RemoteSession }
    | { type: 'session.removed'; id: string }
    | { type: 'machine.updated'; machine: Machine }
    | { type: 'notes.updated'; machine_id: number; notes: ProjectNotes[] }
    | { type: 'usage.updated'; machine_id: number; usage: PlanUsage[] }
    | ({ type: 'projects.updated' } & MachineProjects)
    | { type: 'session.start_result'; machine_id: number; request_id: string | null; id: string | null; error: string | null }
    | { type: 'output'; id: string; data: string; snapshot: boolean; cols: number | null; rows: number | null }
    | { type: 'watch'; id: string; live: boolean }
    | { type: 'upload.saved'; id: string; upload: string; paste: string | null; error: string | null }
    | { type: 'heartbeat' }
    | { type: 'updates.updated'; updates: Updates }
    | { type: 'system.updated'; machine_id: number; memoryTotal: number; sample: SystemSample; sessions: SessionShare[] | null };

/** Files pasted into a terminal: the largest the machine takes, and the piece sent at a time. */
const UPLOAD_MAX = 25 * 1024 * 1024;
const UPLOAD_CHUNK = 384 * 1024;

function uploadId(): string {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function base64Of(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
        reader.onerror = () => reject(new Error('The file couldn’t be read.'));
        reader.readAsDataURL(blob);
    });
}

/** How far back the system monitor's charts go, with a little to spare. */
const SYSTEM_HISTORY_MS = 135_000;

/** A server that sends heartbeats (every 20 s) and then nothing for this long is gone. */
const SILENT_MS = 50_000;
/** Back after this long hidden (a sleep, another tab): fetch everything again. */
const AWAY_MS = 30_000;

export type SessionAction = 'answer' | 'message' | 'stop' | 'hold' | 'unhold' | 'rename' | 'restart' | 'fork' | 'remove';

type Live = {
    connection: Connection;
    loaded: boolean;
    sessions: RemoteSession[];
    machines: Machine[];
    /** Every machine's project notes. */
    notes: ProjectNotes[];
    /** Each machine's plan usage, by machine id. */
    usage: Record<number, PlanUsage[]>;
    /** Each machine's projects (sidebar order) and installed agents, by machine id. */
    projects: Record<number, MachineProjects>;
    /** This server's version and the latest release; null from servers before 0.2.31. */
    updates: Updates | null;
    /** Each machine's system monitor, by machine id: only while a page shows it. */
    system: Record<number, MachineSystem>;
    /** A system monitor is on screen: machines measure while one is (and the page can be
     *  seen). Returns the function to call when it's gone. */
    showMonitor: () => () => void;
    /** Actions sent but not yet confirmed by the machine, by session id. */
    pending: Record<string, string>;
    reload: () => Promise<void>;
    act: (session: RemoteSession, action: SessionAction, body?: Record<string, unknown>, label?: string) => Promise<boolean>;
    answer: (session: RemoteSession, choice: ApprovalChoice) => Promise<boolean>;
    /** Opens a terminal view: the machine streams it while at least one view is open. */
    watch: (id: string, listener: TerminalListener) => () => void;
    input: (id: string, data: string) => void;
    /** Sends a file pasted or dropped into a session's terminal to its machine (0.2.35+), which
     *  saves it; resolves with the text to paste there (its quoted path). Throws with why not. */
    upload: (id: string, file: Blob, name: string) => Promise<string>;
    /** Gives a watched session this view's terminal size; null hands it back to Termlab's. */
    resize: (id: string, size: { cols: number; rows: number } | null) => void;
    /** Saves a project's notes on its machine; false (after a toast) when that failed. */
    saveNotes: (machineId: number, path: string, text: string) => Promise<boolean>;
    /** Starts a session; resolves with its id once the machine started it. Throws with why not. */
    startSession: (machineId: number, req: StartSessionRequest) => Promise<string>;
    /** Moves a project before another (null: to the end), in Termlab too. */
    moveProject: (machineId: number, folderId: number, before: number | null) => Promise<void>;
};

const LiveContext = createContext<Live | null>(null);

export function useLive(): Live {
    const live = useContext(LiveContext);
    if (!live) {
        throw new Error('useLive must be used inside <LiveProvider>');
    }

    return live;
}

function wsUrl(): string {
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';

    return `${scheme}://${window.location.host}/api/ws`;
}

/**
 * The one live connection to the server (`/api/ws`): keeps sessions and
 * machines in sync and carries terminal output and keystrokes.
 */
export function LiveProvider({ children, onSignedOut }: { children: ReactNode; onSignedOut: () => void }) {
    const toast = useToast();
    const [connection, setConnection] = useState<Connection>('connecting');
    const [loaded, setLoaded] = useState(false);
    const [sessions, setSessions] = useState<RemoteSession[]>([]);
    const [machines, setMachines] = useState<Machine[]>([]);
    const [pending, setPending] = useState<Record<string, string>>({});
    const [notes, setNotes] = useState<ProjectNotes[]>([]);
    const [usage, setUsage] = useState<Record<number, PlanUsage[]>>({});
    const [projects, setProjects] = useState<Record<number, MachineProjects>>({});
    const [system, setSystem] = useState<Record<number, MachineSystem>>({});
    const [updates, setUpdates] = useState<Updates | null>(null);
    /** System monitors on screen, and what the server was last told. */
    /** Files on their way to a machine, by upload id, until it says they're saved. */
    const uploads = useRef(new Map<string, { resolve: (paste: string) => void; reject: (e: Error) => void }>());
    const monitors = useRef(0);
    const monitorSent = useRef(false);
    /** Session starts waiting for the machine's answer, by request id. */
    const starts = useRef(new Map<string, (r: { id: string | null; error: string | null }) => void>());

    const socket = useRef<WebSocket | null>(null);
    const listeners = useRef(new Map<string, Set<TerminalListener>>());

    const send = useCallback((message: unknown) => {
        const ws = socket.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(message));
        }
    }, []);

    const reload = useCallback(async () => {
        try {
            const data = await api.get<{
                machines: Machine[];
                sessions: RemoteSession[];
                notes?: ProjectNotes[];
                usage?: { machine_id: number; usage: PlanUsage[] }[];
                projects?: MachineProjects[];
                system?: ({ machine_id: number } & MachineSystem)[];
                updates?: Updates;
            }>('/api/overview');
            setUpdates(data.updates ?? null);
            setSystem(Object.fromEntries((data.system ?? []).map(({ machine_id, ...s }) => [machine_id, s])));
            setProjects(Object.fromEntries((data.projects ?? []).filter(Boolean).map((p) => [p.machine_id, p])));
            setMachines(data.machines);
            setSessions(data.sessions);
            setNotes(data.notes ?? []);
            setUsage(Object.fromEntries((data.usage ?? []).map((u) => [u.machine_id, u.usage])));
            setLoaded(true);
        } catch {
            // 401 is handled by the API client; anything else retries on reconnect.
        }
    }, []);

    /** Tells the server whether this page shows a system monitor now (`force`: also when unchanged). */
    const syncMonitor = useCallback(
        (force = false) => {
            const on = monitors.current > 0 && document.visibilityState === 'visible';
            if (!force && on === monitorSent.current) return;
            monitorSent.current = on;
            send({ type: 'monitor', on });
        },
        [send],
    );

    const showMonitor = useCallback(() => {
        monitors.current += 1;
        syncMonitor();

        return () => {
            monitors.current -= 1;
            syncMonitor();
        };
    }, [syncMonitor]);

    useEffect(() => {
        const onVisible = () => syncMonitor();
        document.addEventListener('visibilitychange', onVisible);

        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [syncMonitor]);

    useEffect(() => {
        let closed = false;
        let attempt = 0;
        let timer: number | undefined;
        /** When the socket last heard anything, and whether this server sends heartbeats. */
        let heardAt = Date.now();
        let beats = false;
        let hiddenAt: number | null = null;

        const lost = (ws: WebSocket) => {
            if (socket.current === ws) {
                socket.current = null;
            }
            if (closed) {
                return;
            }
            attempt += 1;
            setConnection('reconnecting');
            // A refused upgrade can mean the session ended: ask the server.
            void api
                .get<{ signed_in: boolean }>('/api/state')
                .then((s) => {
                    if (!s.signed_in) {
                        closed = true;
                        onSignedOut();
                    }
                })
                .catch(() => {});
            const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
            window.clearTimeout(timer);
            timer = window.setTimeout(connect, delay);
        };

        /** A socket that died without closing (the computer slept, the network changed): it
         *  can stay "open" for hours while nothing arrives. Give up on it and connect again. */
        const drop = (ws: WebSocket) => {
            ws.onclose = null;
            ws.onmessage = null;
            ws.close();
            lost(ws);
        };
        const stale = () => beats && Date.now() - heardAt > SILENT_MS;
        const check = () => {
            const ws = socket.current;
            if (ws && ws.readyState === WebSocket.OPEN && stale()) {
                drop(ws);
            }
        };
        /** Back from a sleep or another tab: a dead socket reconnects; a live one catches up. */
        const wake = () => {
            const ws = socket.current;
            if (!ws || ws.readyState !== WebSocket.OPEN) {
                return;
            }
            if (stale()) {
                drop(ws);
            } else {
                void reload();
            }
        };
        const onVisible = () => {
            if (document.visibilityState === 'hidden') {
                hiddenAt = Date.now();
                return;
            }
            if (hiddenAt !== null && Date.now() - hiddenAt > AWAY_MS) {
                wake();
            } else {
                check();
            }
            hiddenAt = null;
        };
        const watchdog = window.setInterval(check, 5_000);
        document.addEventListener('visibilitychange', onVisible);
        window.addEventListener('online', wake);

        const connect = () => {
            setConnection(attempt === 0 ? 'connecting' : 'reconnecting');
            const ws = new WebSocket(wsUrl());
            socket.current = ws;

            ws.onopen = () => {
                attempt = 0;
                heardAt = Date.now();
                syncMonitor(true);
                setConnection('connected');
                // Catch up on anything missed while disconnected, and reopen terminal views.
                void reload();
                for (const id of listeners.current.keys()) {
                    ws.send(JSON.stringify({ type: 'watch', id, on: true }));
                }
            };

            ws.onmessage = (event) => {
                heardAt = Date.now();
                let msg: ServerMessage;
                try {
                    msg = JSON.parse(String(event.data)) as ServerMessage;
                } catch {
                    return;
                }

                switch (msg.type) {
                    case 'heartbeat':
                        beats = true;
                        break;
                    case 'updates.updated':
                        setUpdates(msg.updates);
                        break;
                    case 'system.updated': {
                        const { machine_id, memoryTotal, sample, sessions: shares } = msg;
                        setSystem((all) => {
                            const before = all[machine_id]?.history ?? [];
                            const history = [...before.filter((s) => s.at < sample.at && sample.at - s.at <= SYSTEM_HISTORY_MS), sample];

                            return { ...all, [machine_id]: { memoryTotal, history, sessions: shares } };
                        });
                        break;
                    }
                    case 'session.updated': {
                        const next = msg.session;
                        setSessions((list) =>
                            list.some((s) => s.id === next.id)
                                ? list.map((s) => (s.id === next.id ? next : s))
                                : [...list, next],
                        );
                        // A new state from the machine settles any action in flight.
                        setPending((p) => {
                            if (!(next.id in p)) {
                                return p;
                            }
                            const rest = { ...p };
                            delete rest[next.id];

                            return rest;
                        });
                        break;
                    }
                    case 'session.removed':
                        setSessions((list) => list.filter((s) => s.id !== msg.id));
                        setPending((p) => {
                            if (!(msg.id in p)) return p;
                            const rest = { ...p };
                            delete rest[msg.id];

                            return rest;
                        });
                        break;
                    case 'machine.updated': {
                        const next = msg.machine;
                        setMachines((list) =>
                            list.some((m) => m.id === next.id)
                                ? list.map((m) => (m.id === next.id ? next : m))
                                : [...list, next],
                        );
                        break;
                    }
                    case 'notes.updated': {
                        const { machine_id, notes: list } = msg;
                        setNotes((all) => [...all.filter((n) => n.machine_id !== machine_id), ...list]);
                        break;
                    }
                    case 'usage.updated': {
                        const { machine_id, usage: list } = msg;
                        setUsage((all) => ({ ...all, [machine_id]: list }));
                        break;
                    }
                    case 'projects.updated': {
                        const { machine_id, projects: list, agents } = msg;
                        setProjects((all) => ({ ...all, [machine_id]: { machine_id, projects: list, agents } }));
                        break;
                    }
                    case 'session.start_result': {
                        const done = msg.request_id ? starts.current.get(msg.request_id) : undefined;
                        if (done && msg.request_id) {
                            starts.current.delete(msg.request_id);
                            done({ id: msg.id, error: msg.error });
                        }
                        break;
                    }
                    case 'output':
                        listeners.current.get(msg.id)?.forEach((l) =>
                            l({ type: 'output', data: msg.data, snapshot: msg.snapshot, cols: msg.cols, rows: msg.rows }),
                        );
                        break;
                    case 'watch':
                        listeners.current.get(msg.id)?.forEach((l) => l({ type: 'watch', live: msg.live }));
                        break;
                    case 'upload.saved': {
                        const waiting = uploads.current.get(msg.upload);
                        if (!waiting) break;
                        uploads.current.delete(msg.upload);
                        if (msg.paste) waiting.resolve(msg.paste);
                        else waiting.reject(new Error(msg.error ?? 'The computer didn’t save the file.'));
                        break;
                    }
                }
            };

            ws.onclose = () => lost(ws);
        };

        connect();

        return () => {
            closed = true;
            window.clearTimeout(timer);
            window.clearInterval(watchdog);
            document.removeEventListener('visibilitychange', onVisible);
            window.removeEventListener('online', wake);
            socket.current?.close();
            socket.current = null;
        };
    }, [reload, onSignedOut, syncMonitor]);

    const watch = useCallback(
        (id: string, listener: TerminalListener) => {
            let set = listeners.current.get(id);
            if (!set) {
                set = new Set();
                listeners.current.set(id, set);
                send({ type: 'watch', id, on: true });
            }
            set.add(listener);

            return () => {
                const current = listeners.current.get(id);
                if (!current) {
                    return;
                }
                current.delete(listener);
                if (current.size === 0) {
                    listeners.current.delete(id);
                    send({ type: 'watch', id, on: false });
                }
            };
        },
        [send],
    );

    const input = useCallback((id: string, data: string) => send({ type: 'input', id, data }), [send]);
    const upload = useCallback(async (id: string, file: Blob, name: string): Promise<string> => {
        if (file.size > UPLOAD_MAX) {
            throw new Error(`${name} is larger than ${UPLOAD_MAX / 1024 / 1024} MB.`);
        }
        const ws = socket.current;
        const gone = () => socket.current !== ws || !ws || ws.readyState !== WebSocket.OPEN;
        if (gone()) throw new Error('Not connected to the server.');
        const key = uploadId();
        let timer = 0;
        const saved = new Promise<string>((resolve, reject) => {
            const done = <T,>(f: (v: T) => void) => (v: T) => {
                window.clearTimeout(timer);
                f(v);
            };
            uploads.current.set(key, { resolve: done(resolve), reject: done(reject) });
        });
        try {
            for (let seq = 0, at = 0; seq === 0 || at < file.size; seq++, at += UPLOAD_CHUNK) {
                const data = await base64Of(file.slice(at, at + UPLOAD_CHUNK));
                if (gone()) throw new Error('The connection to the server dropped. Try again.');
                ws!.send(JSON.stringify({ type: 'upload', id, upload: key, name, seq, data, last: at + UPLOAD_CHUNK >= file.size }));
                // Don't queue the whole file in the browser: let the socket drain first.
                while (ws!.bufferedAmount > 4 * UPLOAD_CHUNK && !gone()) {
                    await new Promise((r) => window.setTimeout(r, 25));
                }
            }
        } catch (e) {
            uploads.current.delete(key);
            throw e;
        }
        timer = window.setTimeout(() => {
            const waiting = uploads.current.get(key);
            uploads.current.delete(key);
            waiting?.reject(new Error('The computer didn’t answer. Is Termlab up to date there?'));
        }, 60_000);
        return saved;
    }, []);
    const resize = useCallback(
        (id: string, size: { cols: number; rows: number } | null) =>
            send(size ? { type: 'resize', id, cols: size.cols, rows: size.rows } : { type: 'resize', id, release: true }),
        [send],
    );

    const act = useCallback(
        async (session: RemoteSession, action: SessionAction, body: Record<string, unknown> = {}, label = 'Sent') => {
            setPending((p) => ({ ...p, [session.id]: label }));
            const clear = () =>
                setPending((p) => {
                    if (p[session.id] !== label) return p;
                    const rest = { ...p };
                    delete rest[session.id];

                    return rest;
                });
            try {
                await api.post(`/api/sessions/${encodeURIComponent(session.id)}/${action}`, body);
                // A fork changes another session, and a restart can fail on the machine without
                // a word: don't show them in flight forever.
                if (action === 'fork' || action === 'restart') window.setTimeout(clear, 8000);

                return true;
            } catch (e) {
                clear();
                toast.error(errorMessage(e, 'Could not reach the server.'));

                return false;
            }
        },
        [toast],
    );

    const answer = useCallback(
        (session: RemoteSession, choice: ApprovalChoice) =>
            act(session, 'answer', { choice }, choice === 'deny' ? 'Denying…' : 'Allowing…'),
        [act],
    );

    const saveNotes = useCallback(
        async (machineId: number, path: string, text: string) => {
            try {
                await api.put(`/api/machines/${machineId}/notes`, { path, text });

                return true;
            } catch (e) {
                toast.error(errorMessage(e, 'Could not save the notes.'));

                return false;
            }
        },
        [toast],
    );

    const startSession = useCallback(async (machineId: number, req: StartSessionRequest) => {
        const requestId = crypto.randomUUID();
        const result = new Promise<{ id: string | null; error: string | null }>((resolve) => {
            starts.current.set(requestId, resolve);
            window.setTimeout(() => {
                if (starts.current.delete(requestId)) {
                    resolve({ id: null, error: 'The computer didn’t answer. The session may still have started.' });
                }
            }, 30_000);
        });
        try {
            await api.post(`/api/machines/${machineId}/sessions`, { request_id: requestId, ...req });
        } catch (e) {
            starts.current.delete(requestId);
            throw new Error(errorMessage(e, 'Could not reach the server.'));
        }
        const r = await result;
        if (!r.id) {
            throw new Error(r.error ?? 'The session didn’t start.');
        }

        return r.id;
    }, []);

    const moveProject = useCallback(
        async (machineId: number, folderId: number, before: number | null) => {
            // Shown moved straight away; the machine's list follows.
            setProjects((all) => {
                const mp = all[machineId];
                if (!mp) return all;
                const moving = mp.projects.find((p) => p.id === folderId);
                if (!moving) return all;
                const rest = mp.projects.filter((p) => p.id !== folderId);
                const at = before === null ? rest.length : Math.max(0, rest.findIndex((p) => p.id === before));
                rest.splice(at, 0, moving);

                return { ...all, [machineId]: { ...mp, projects: rest } };
            });
            try {
                await api.post(`/api/machines/${machineId}/projects/move`, { folder_id: folderId, before });
            } catch (e) {
                toast.error(errorMessage(e, 'Could not move the project.'));
                void reload();
            }
        },
        [toast, reload],
    );

    const value = useMemo<Live>(
        () => ({ connection, loaded, sessions, machines, notes, usage, projects, system, showMonitor, updates, pending, reload, act, answer, watch, input, upload, resize, saveNotes, startSession, moveProject }),
        [connection, loaded, sessions, machines, notes, usage, projects, system, showMonitor, updates, pending, reload, act, answer, watch, input, upload, resize, saveNotes, startSession, moveProject],
    );

    return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
