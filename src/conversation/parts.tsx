// Small things the composer, the request cards and the start form share.
import Claude from '@lobehub/icons/es/Claude/components/Mono';
import type { ComponentProps, ReactNode } from 'react';
import { useEffect, useState } from 'react';

import { cn } from '@/components/ui/utils';
import type { Ask, Question, TurnItem, Who } from './contract';
import './writing.css';

const ENGINE_NAMES: Record<string, string> = {
	'claude-code': 'Claude',
	claude: 'Claude',
	codex: 'Codex',
	opencode: 'OpenCode',
	'antigravity-cli': 'Antigravity',
	pi: 'Pi',
};

/** What to call an engine in a sentence. */
export function engineName(id: string | null | undefined): string {
	return (id && ENGINE_NAMES[id]) || id || 'The agent';
}

/** One colour, always beside the engine's name. */
export function EngineMark({ engine }: { engine: string | null | undefined }) {
	return engineName(engine) === 'Claude' ? (
		<Claude size={14} className="cvw-mark" aria-hidden="true" />
	) : null;
}

export function Btn({
	look,
	off,
	className,
	onClick,
	children,
	...rest
}: ComponentProps<'button'> & {
	look?: 'main' | 'ghost' | 'icon';
	/** Not possible now. It stays focusable, so its reason can be read. */
	off?: boolean;
	children?: ReactNode;
}) {
	return (
		<button
			type="button"
			className={cn(
				'cvw-btn',
				look === 'main' && 'main',
				look === 'ghost' && 'ghost',
				look === 'icon' && 'ghost icon',
				className
			)}
			aria-disabled={off || undefined}
			onClick={(e) => {
				if (off) e.preventDefault();
				else onClick?.(e);
			}}
			{...rest}
		>
			{children}
		</button>
	);
}

// C0 and C1 controls (not tab or newline), and the invisible characters that
// reorder or hide text.
const HIDDEN =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: finding them is the point
	/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;

/** Text a person is asked to approve, with nothing in it left invisible. */
export function visible(text: string): string {
	return text
		.replace(/\r\n/g, '\n')
		.replace(
			HIDDEN,
			(c) => `\\u{${c.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')}}`
		);
}

/** "14:35", with the date when it wasn't today. */
export function clock(ms: number, now = Date.now()): string {
	const at = new Date(ms);
	const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	if (at.toDateString() === new Date(now).toDateString()) return time;
	return `${at.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

function waited(ms: number): string {
	const min = Math.floor(ms / 60_000);
	if (min < 1) return 'Less than a minute';
	return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** How long a request has waited, kept current. */
export function Waiting({ since }: { since: number }) {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 20_000);
		return () => clearInterval(timer);
	}, []);
	return <>{waited(now - since)}</>;
}

/** ", from Ned's phone, 14:35": the end of a sentence about an answer. */
export function byline(by: Who | null, at: number): string {
	return `${by?.name ? `, from ${by.name}` : ''}, ${clock(at)}`;
}

/** The requests still open in a turn's items, a subagent's included. */
export function openRequests(items: TurnItem[]): (Ask | Question)[] {
	return items.flatMap((item) => {
		if (item.type === 'ask') return item.ask.resolved ? [] : [item.ask];
		if (item.type === 'question') return item.question.resolved ? [] : [item.question];
		return item.type === 'subagent' ? openRequests(item.items) : [];
	});
}
