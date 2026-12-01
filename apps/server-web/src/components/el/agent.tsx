import { useId } from 'react';
import { AGENTS, agentId, type AgentId } from '@/lib/format';

// The agents' marks, the same drawings as the desktop app's AgentLogo (simplified shapes in
// the spirit of each maker's logo; not the official artwork).

const MISTRAL_ROWS: { color: string; cells: number[] }[] = [
    { color: '#FFD800', cells: [0, 4] },
    { color: '#FFAF00', cells: [0, 1, 3, 4] },
    { color: '#FF8205', cells: [0, 1, 2, 3, 4] },
    { color: '#FA500F', cells: [0, 2, 4] },
    { color: '#E10500', cells: [0, 4] },
];

export function AgentLogo({ agent, size = 14 }: { agent: AgentId; size?: number }) {
    const gradient = useId();
    const common = { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true } as const;
    switch (agent) {
        case 'claude':
            return (
                <svg {...common} fill="none" stroke="#D97757" strokeWidth="2.3" strokeLinecap="round">
                    <path d="M12 9.8V2.4M13.1 10.09l2.7-4.67M13.91 10.9l6.4-3.7M14.2 12h5.4M13.91 13.1l6.4 3.7M13.1 13.91l2.7 4.67M12 14.2v7.4M10.9 13.91l-2.7 4.67M10.09 13.1l-6.4 3.7M9.8 12H4.4M10.09 10.9l-6.4-3.7M10.9 10.09 8.2 5.42" />
                </svg>
            );
        case 'codex':
            return (
                <svg {...common} fill="none" stroke="#E8EAED" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    {[0, 60, 120, 180, 240, 300].map((turn) => (
                        <path key={turn} transform={`rotate(${turn} 12 12)`} d="M9.3 10.45V5.5a3.75 3.75 0 0 1 6.9-2.05" />
                    ))}
                    <path d="M12 8.9l2.7 1.55v3.1L12 15.1l-2.7-1.55v-3.1z" strokeWidth="1.3" />
                </svg>
            );
        case 'vibe':
            return (
                <svg {...common}>
                    {MISTRAL_ROWS.map((row, y) =>
                        row.cells.map((x) => <rect key={`${x}-${y}`} x={2 + x * 4} y={2 + y * 4} width="4.1" height="4.1" fill={row.color} />),
                    )}
                </svg>
            );
        case 'opencode':
            return (
                <svg {...common}>
                    <path fill="#F1ECEC" fillRule="evenodd" d="M5 2h14v20H5zM8.5 5.5v13h7v-13z" />
                    <rect x="8.5" y="12" width="7" height="6.5" fill="#8A8380" />
                </svg>
            );
        case 'gemini':
            return (
                <svg {...common}>
                    <defs>
                        <linearGradient id={gradient} x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
                            <stop offset="0" stopColor="#1A73E8" />
                            <stop offset="1" stopColor="#A8C7FA" />
                        </linearGradient>
                    </defs>
                    <path
                        fill={`url(#${gradient})`}
                        d="M12 2.5c.7 5 4.5 8.8 9.5 9.5-5 .7-8.8 4.5-9.5 9.5-.7-5-4.5-8.8-9.5-9.5 5-.7 8.8-4.5 9.5-9.5z"
                    />
                </svg>
            );
        case 'copilot':
            return (
                <svg {...common}>
                    <rect x="2.5" y="6.5" width="19" height="13" rx="5.5" fill="#E6EDF3" />
                    <rect x="5.3" y="9.6" width="5.6" height="5.4" rx="2.2" fill="#22262E" />
                    <rect x="13.1" y="9.6" width="5.6" height="5.4" rx="2.2" fill="#22262E" />
                </svg>
            );
        case 'cursor':
            return (
                <svg {...common}>
                    <path fill="#8E8E93" d="M12 2l9 5-9 5-9-5z" />
                    <path fill="#C7C7CC" d="M3 7l9 5v10l-9-5z" />
                    <path fill="#EDEDED" d="M21 7l-9 5v10l9-5z" />
                </svg>
            );
        case 'qwen':
            return (
                <svg {...common} fill="none" stroke="#A9A3FF" strokeWidth="2.2" strokeLinejoin="round">
                    <path d="M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5z" />
                    <path d="M12 8l3.5 2v4L12 16l-3.5-2v-4z" fill="#A9A3FF" stroke="none" />
                </svg>
            );
        case 'droid':
            return (
                <svg {...common}>
                    <path d="M12 2.5v3" stroke="#FF8E52" strokeWidth="2" strokeLinecap="round" />
                    <rect x="4" y="6" width="16" height="13" rx="4" fill="#FF8E52" />
                    <circle cx="9" cy="12.5" r="1.9" fill="#3A2113" />
                    <circle cx="15" cy="12.5" r="1.9" fill="#3A2113" />
                </svg>
            );
        case 'crush':
            return (
                <svg {...common}>
                    <defs>
                        <linearGradient id={gradient} x1="3" y1="4" x2="21" y2="20" gradientUnits="userSpaceOnUse">
                            <stop offset="0" stopColor="#FF7AC6" />
                            <stop offset="1" stopColor="#9F6BFF" />
                        </linearGradient>
                    </defs>
                    <path
                        fill={`url(#${gradient})`}
                        d="M12 20.5S3 15.2 3 9.2A4.7 4.7 0 0 1 12 7a4.7 4.7 0 0 1 9 2.2c0 6-9 11.3-9 11.3z"
                    />
                </svg>
            );
        case 'amp':
        case 'goose':
        case 'aider':
            return (
                <svg {...common}>
                    <text
                        x="12"
                        y="16.6"
                        textAnchor="middle"
                        fontSize={agent === 'aider' ? 11.5 : 13}
                        fontWeight="700"
                        fontFamily={agent === 'aider' ? 'ui-monospace, Menlo, monospace' : 'system-ui, sans-serif'}
                        fill={agent === 'amp' ? '#FF7A5C' : agent === 'aider' ? '#5EE08E' : '#F2F2F2'}
                    >
                        {agent === 'amp' ? 'A' : agent === 'aider' ? 'ai' : 'G'}
                    </text>
                </svg>
            );
        case 'shell':
            return (
                <svg {...common} fill="none" stroke="#C9CED6" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M4 6l6 6-6 6M12 18h8" />
                </svg>
            );
        case 'antigravity':
            return (
                <svg {...common}>
                    <defs>
                        <linearGradient id={gradient} x1="3" y1="20" x2="21" y2="4" gradientUnits="userSpaceOnUse">
                            <stop offset="0" stopColor="#4285F4" />
                            <stop offset="0.55" stopColor="#9B72CB" />
                            <stop offset="1" stopColor="#D96570" />
                        </linearGradient>
                    </defs>
                    <path fill={`url(#${gradient})`} d="M12 2c.5 5.4 4.6 9.5 10 10-5.4.5-9.5 4.6-10 10-.5-5.4-4.6-9.5-10-10 5.4-.5 9.5-4.6 10-10z" />
                </svg>
            );
    }
}

/** The agent's tile: its mark on its tint. */
export function Monogram({ agent, size = 28 }: { agent: string; size?: number }) {
    const id = agentId(agent);
    const a = AGENTS[id];

    return (
        <span
            className="monogram"
            style={{ background: a.bg, color: a.fg, width: size, height: size, borderRadius: size >= 36 ? 9 : size >= 32 ? 8 : 7 }}
            title={a.name}
            aria-hidden="true"
        >
            <AgentLogo agent={id} size={Math.round(size * 0.62)} />
        </span>
    );
}
