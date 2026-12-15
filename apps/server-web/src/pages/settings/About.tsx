import { useAppState } from '@/app-state';
import { LogoMark } from '@/components/el/logo';
import { Icon } from '@/layouts/nav';
import { useLive } from '@/live/LiveProvider';
import { atLeast, timeAgo } from '@/lib/format';
import type { Updates } from '@/types';
import { Group, Row } from './Appearance';

const REPO = 'https://github.com/pascallieverse/termlab';

const LINKS = [
    { href: REPO, label: 'Source code', desc: 'github.com/pascallieverse/termlab' },
    { href: `${REPO}/blob/main/docs/self-hosting.md`, label: 'Self-hosting guide', desc: 'Install, HTTPS, backups and upgrades' },
    { href: `${REPO}/blob/main/docs/server-protocol.md`, label: 'API and protocol', desc: 'For scripts and integrations' },
    { href: `${REPO}/releases`, label: 'Releases', desc: 'New versions of Termlab and Termlab Server' },
];

/** How to upgrade, for the way this server was installed (docs/self-hosting.md). */
function upgradeSteps(u: Updates): { title: string; code: string }[] {
    const target = u.arch === 'aarch64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
    const binary = {
        title: 'Binary (systemd)',
        code: [
            `sudo curl -L -o /usr/local/bin/termlab-server.new \\`,
            `  ${REPO}/releases/latest/download/termlab-server-${target}`,
            'sudo install -m 0755 /usr/local/bin/termlab-server.new /usr/local/bin/termlab-server',
            'sudo systemctl restart termlab-server',
        ].join('\n'),
    };
    const docker = {
        title: 'Docker',
        code: ['docker pull ghcr.io/pascallieverse/termlab-server:latest', '# then recreate the container with the same volume and settings'].join('\n'),
    };

    return u.install === 'docker' ? [docker, binary] : [binary, docker];
}

/** The server's version against the latest release, and how to upgrade when it's behind. */
function UpdateStatus({ updates: u }: { updates: Updates }) {
    if (!u.enabled) {
        return (
            <Group title="Updates" note="Started with TERMLAB_UPDATE_CHECK=false: the server doesn't look for new versions.">
                <Row title="Not checked" desc={<a href={`${REPO}/releases`} target="_blank" rel="noreferrer">See the releases on GitHub</a>} />
            </Group>
        );
    }
    if (!u.latest) {
        return (
            <Group title="Updates" note="The server looks on GitHub when it starts and every six hours. Nothing is downloaded or installed.">
                <Row title="Not checked yet" desc="It looks shortly after starting, and again if GitHub couldn't be reached." />
            </Group>
        );
    }
    const released = u.latest.published_at ? ` · released ${timeAgo(u.latest.published_at)}` : '';
    if (!u.available) {
        return (
            <Group title="Updates" note="The server looks on GitHub when it starts and every six hours. Nothing is downloaded or installed.">
                <Row title="Up to date" desc={`${u.latest.version} is the latest release${released} · checked ${timeAgo(u.latest.checked_at)}`} />
            </Group>
        );
    }

    return (
        <Group title="Updates" note="Upgrading keeps the data folder: paired computers, webhooks and your account stay. Computers reconnect by themselves; reload this page after.">
            <Row
                title={<span className="text-amber-soft">Termlab Server {u.latest.version} is out</span>}
                desc={
                    <>
                        This server runs {u.current}
                        {released} ·{' '}
                        <a href={u.latest.url} target="_blank" rel="noreferrer">
                            What's new
                        </a>
                    </>
                }
            />
            {upgradeSteps(u).map((step, i) => (
                <div key={step.title} className="settings-row flex-col items-stretch gap-2">
                    <span className="text-xs text-dim">
                        {step.title}
                        {i === 0 && ' (this server)'}
                    </span>
                    <pre className="m-0 overflow-x-auto rounded-[8px] border border-line bg-term p-3 font-mono text-[12px] leading-relaxed text-ink-soft select-all">{step.code}</pre>
                </div>
            ))}
        </Group>
    );
}

/** Settings › About: the server's version, its license and source, and the linked Termlabs. */
export function AboutSection() {
    const { state } = useAppState();
    const live = useLive();
    const machines = [...live.machines].sort((a, b) => a.name.localeCompare(b.name));
    const name = state.server_name && state.server_name !== 'Termlab Server' ? state.server_name : null;
    /** The latest release: Termlab and Termlab Server share version numbers. */
    const latest = live.updates?.latest?.version ?? null;

    return (
        <>
            <div className="about-hero">
                <span className="about-logo">
                    <LogoMark size={30} />
                </span>
                <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="about-name">Termlab Server</div>
                    <div className="text-[13px] text-dim">
                        Version <span className="font-mono">{state.version}</span>
                        {name && <> · {name}</>}
                    </div>
                </div>
            </div>

            {live.updates && <UpdateStatus updates={live.updates} />}

            <Group
                title="Open source"
                note="Fair Source (FSL-1.1-ALv2): free to use, change and run yourself; each version becomes Apache 2.0 two years after its release."
            >
                {LINKS.map((l) => (
                    <a key={l.href} href={l.href} target="_blank" rel="noreferrer" className="settings-row clickable about-link">
                        <span className="settings-row-text">
                            <span className="settings-row-title">{l.label}</span>
                            <span className="text-xs text-dim">{l.desc}</span>
                        </span>
                        <span className="text-faint" aria-hidden="true">
                            <Icon name="external" size={14} />
                        </span>
                        <span className="sr-only">(opens in a new tab)</span>
                    </a>
                ))}
            </Group>

            <Group
                title="Linked machines"
                note={`Each computer runs its own Termlab; update it from Termlab's Settings › About${latest ? ` (${latest} is the latest)` : ''}.`}
            >
                {machines.length === 0 ? (
                    <Row title="No machines yet" desc="Pair one under Machines." />
                ) : (
                    machines.map((m) => (
                        <Row
                            key={m.id}
                            title={
                                <>
                                    <span aria-hidden="true" className="dot" style={{ background: m.online ? '#3FB950' : '#8B929C' }} />
                                    {m.name}
                                    <span className="sr-only">{m.online ? '(online)' : '(offline)'}</span>
                                </>
                            }
                            desc={m.online ? (m.os ?? 'Online') : `Offline · seen ${timeAgo(m.last_seen_at)}`}
                        >
                            <span className="flex flex-col items-end gap-0.5">
                                <span className="font-mono text-[13px] text-ink-soft">{m.version ? `Termlab ${m.version}` : '—'}</span>
                                {latest && m.version && !atLeast(m.version, latest) && <span className="text-xs text-amber-soft">Update available</span>}
                            </span>
                        </Row>
                    ))
                )}
            </Group>
        </>
    );
}
