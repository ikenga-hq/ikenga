// The state mark, the engine's logo and the one-line row a conversation is
// listed with. State is a shape and a word; colour only repeats it. The logo
// is one colour, because colour here means state (design decisions 11, 15).
//
// The one-colour files directly: each package index also pulls in its avatars
// and, with them, a whole component library.

import Antigravity from '@lobehub/icons/es/Antigravity/components/Mono';
import Claude from '@lobehub/icons/es/Claude/components/Mono';
import Codex from '@lobehub/icons/es/Codex/components/Mono';
import OpenCode from '@lobehub/icons/es/OpenCode/components/Mono';

import { cn } from '@/components/ui/utils';
import type { SessionState } from '@/lib/transport/chat-client';
import '@/conversation/status-colours.css';

import { engineName } from './store';

const SHAPE: Record<SessionState, { d: string; fill?: boolean; colour: string }> = {
	needs_you: { d: 'M6 .6 11.4 6 6 11.4.6 6Z', fill: true, colour: 'var(--achievement-mark)' },
	starting: {
		d: 'M6 1.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9Z',
		fill: true,
		colour: 'var(--live-mark)',
	},
	running: {
		d: 'M6 1.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9Z',
		fill: true,
		colour: 'var(--live-mark)',
	},
	idle: { d: 'M6 2a4 4 0 1 0 0 8a4 4 0 1 0 0-8Z', colour: 'var(--fg-muted)' },
	failed: { d: 'M2 2 10 10M10 2 2 10', colour: 'var(--danger-mark)' },
	interrupted: { d: 'M2 2 10 10M10 2 2 10', colour: 'var(--danger-mark)' },
	parked: { d: 'M4 2v8M8 2v8', colour: 'var(--fg-muted)' },
	in_terminal: { d: 'M2 3 5.5 6 2 9M6.5 10H11', colour: 'var(--fg-muted)' },
};

/** Always next to the word it repeats, so it has no name of its own. */
export function SessionStateMark({
	state,
	className,
}: {
	state: SessionState;
	className?: string;
}) {
	const { d, fill, colour } = SHAPE[state] ?? SHAPE.idle;
	return (
		<svg
			viewBox="0 0 12 12"
			aria-hidden="true"
			data-session-state={state}
			className={cn('size-2.5 shrink-0', className)}
			style={{ color: colour }}
			fill={fill ? 'currentColor' : 'none'}
			stroke={fill ? undefined : 'currentColor'}
			strokeWidth={fill ? undefined : 2}
		>
			<path d={d} />
		</svg>
	);
}

const LOGO = {
	'claude-code': Claude,
	codex: Codex,
	opencode: OpenCode,
	'antigravity-cli': Antigravity,
} as const;

export function EngineMark({
	engine,
	size = 14,
	className,
}: {
	engine: string;
	size?: number;
	className?: string;
}) {
	const Logo = LOGO[engine as keyof typeof LOGO];
	const name = engineName(engine);
	return (
		<span
			role="img"
			aria-label={name}
			title={name}
			className={cn('inline-flex shrink-0 text-[var(--fg-muted)]', className)}
		>
			{Logo ? (
				<Logo size={size} aria-hidden="true" />
			) : (
				<span aria-hidden="true" className="font-mono text-[10px]">
					{name.slice(0, 2)}
				</span>
			)}
		</span>
	);
}
