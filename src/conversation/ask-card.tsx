// An approval, in the conversation and in the phone's inbox (docs/chat/spec.md
// §7; design decisions 3, 4, 6, 8, 16 and 17). Ikenga says what kind of action
// it is; what the engine says about it is quoted.
//
// The root carries `data-open-request` while it can be answered, so whoever
// handles "go to the open request" can find it. It never takes focus by itself.
import { diffLines } from 'diff';
import { Info, Lock, PenLine } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import { cn } from '@/components/ui/utils';
import { focusMarkerProps } from '@/lib/keymap/context-keys';
import { useCommands } from '@/lib/keymap/dispatcher';
import type { Ask, AskCardProps, Step } from './contract';
import { Btn, byline, engineName, visible, Waiting } from './parts';

/** Unchanged lines kept around each change. */
const AROUND = 3;

export function isOutside(path: string, folder: string): boolean {
	const tidy = (p: string) => {
		const path = p.replace(/\\/g, '/').replace(/\/+$/, '');
		return /^[a-z]:/i.test(path) ? path.toLowerCase() : path;
	};
	const file = tidy(path);
	// A relative path is inside unless it climbs; a `..` anywhere can't be judged
	// from here, so it counts as outside.
	if (file.split('/').includes('..')) return true;
	if (!/^(\/|~|[a-z]:)/i.test(file)) return false;
	return file !== tidy(folder) && !file.startsWith(`${tidy(folder)}/`);
}

function isAbout(ask: Ask): { path: string | null; outside: boolean } {
	const paths = ask.diffs.map((d) => d.path);
	const fileKind = ['read', 'edit', 'delete', 'move'].includes(ask.kind);
	if (fileKind && ask.target && !paths.includes(ask.target)) paths.push(ask.target);
	const { cwd } = ask;
	return {
		path: paths[0] ?? null,
		outside: Boolean(cwd) && paths.some((p) => isOutside(p, cwd as string)),
	};
}

function heading(ask: Ask): string {
	const who = engineName(ask.engine);
	const where = isAbout(ask).outside ? ' outside the project' : '';
	switch (ask.kind) {
		case 'execute':
			return `${who} wants to run a command`;
		case 'edit':
			return `${who} wants to edit a file${where}`;
		case 'delete':
			return `${who} wants to delete a file${where}`;
		case 'move':
			return `${who} wants to move a file${where}`;
		case 'read':
			return `${who} wants to read a file${where}`;
		case 'search':
			return `${who} wants to search`;
		case 'fetch':
			return `${who} wants to open a web address`;
		default:
			return `${who} wants to use ${visible(ask.tool) || 'a tool'}`;
	}
}

type Line = { mark: '+' | '−' | ' '; text: string; key: string } | { skipped: number; key: string };

function changed(oldText: string | null, newText: string): Line[] {
	const split = (t: string) => (t ? t.replace(/\n$/, '').split('\n') : []);
	const parts = (oldText
		? diffLines(oldText, newText, { timeout: 250 })
		: [{ value: newText, added: true, removed: false }]) ?? [
		{ value: oldText ?? '', added: false, removed: true },
		{ value: newText, added: true, removed: false },
	];
	const out: Line[] = [];
	parts.forEach((part, i) => {
		const lines = split(part.value).map((text, j) => ({
			mark: part.added ? ('+' as const) : part.removed ? ('−' as const) : (' ' as const),
			text,
			key: `${i}.${j}`,
		}));
		const before = i > 0 ? AROUND : 0;
		const after = i < parts.length - 1 ? AROUND : 0;
		if (part.added || part.removed || lines.length <= before + after + 1) {
			out.push(...lines);
			return;
		}
		out.push(...lines.slice(0, before));
		out.push({ skipped: lines.length - before - after, key: `${i}` });
		out.push(...lines.slice(lines.length - after));
	});
	return out;
}

/** The whole proposed change, wrapped: nothing is hidden sideways or cut. The
 *  engine sends no line numbers, so none are shown. */
function Change({ diff }: { diff: Step['diffs'][number] }) {
	const lines = changed(diff.oldText, diff.newText);
	const count = (mark: string) => lines.filter((l) => 'mark' in l && l.mark === mark).length;
	return (
		<div className="cvw-box">
			<div className="cvw-boxh">
				<PenLine aria-hidden="true" />
				<code className="cvw-path">{visible(diff.path)}</code>
				<span className="cvw-count">
					<span className="add">
						+{count('+')}
						<span className="sr-only"> lines added, </span>
					</span>{' '}
					<span className="del">
						−{count('−')}
						<span className="sr-only"> lines removed</span>
					</span>
				</span>
			</div>
			<div className="cvw-diff">
				{lines.map((line) =>
					'skipped' in line ? (
						<div key={line.key} className="skip">
							{line.skipped} unchanged lines
						</div>
					) : (
						<div
							key={line.key}
							className={line.mark === '+' ? 'add' : line.mark === '−' ? 'del' : undefined}
						>
							<span aria-hidden="true">{line.mark}</span>
							<code>
								{line.mark !== ' ' && (
									<span className="sr-only">{line.mark === '+' ? 'Added: ' : 'Removed: '}</span>
								)}
								{visible(line.text) || ' '}
							</code>
						</div>
					)
				)}
			</div>
		</div>
	);
}

/** What it is about, for a sentence. */
function Subject({ ask }: { ask: Ask }) {
	const { path } = isAbout(ask);
	if (ask.kind === 'edit' && path) {
		return (
			<>
				the edit to <code>{visible(path)}</code>
			</>
		);
	}
	return <code>{visible(ask.target ?? ask.tool)}</code>;
}

/** `true`, `false`, or `null` when nobody decided. */
function verdict(outcome: string): boolean | null {
	if (/^allow/.test(outcome)) return true;
	return /^den/.test(outcome) ? false : null;
}

function Answer({ ask, resolved }: { ask: Ask; resolved: NonNullable<Ask['resolved']> }) {
	const { outcome, by, at } = resolved;
	const allowed = verdict(outcome);
	const what = <Subject ask={ask} />;
	const tail = byline(by, at);
	if (allowed !== null) {
		const once = allowed && !/always/.test(outcome);
		return (
			<>
				{allowed ? 'Allowed' : 'Denied'} {what}
				{once ? ' once' : ''}
				{tail}
			</>
		);
	}
	const why =
		{
			expired: 'nobody answered in time',
			interrupted: `${engineName(ask.engine)} was interrupted before anyone answered`,
			cancelled: 'the turn ended before anyone answered',
		}[outcome] ?? 'it closed before anyone answered';
	return (
		<>
			Not allowed: {what}, because {why}
			{tail}
		</>
	);
}

export function AskCard({ ask, blocked, onDecide, onOpen, touch }: AskCardProps) {
	const root = useRef<HTMLElement>(null);
	const id = useId();
	const [mine, setMine] = useState<boolean | null>(null);
	const [sending, setSending] = useState(false);
	const [failed, setFailed] = useState<string | null>(null);
	const [focused, setFocused] = useState(false);
	const { resolved } = ask;
	const live = !resolved && !blocked;

	const decide = async (allow: boolean) => {
		if (!live || sending) return;
		setMine(allow);
		setSending(true);
		setFailed(null);
		try {
			// Stays "sending" until the answer comes back as `resolved`.
			await onDecide(allow);
		} catch (e) {
			setSending(false);
			setFailed(
				(e instanceof Error ? e.message : String(e)).replace(/^[a-z_]+: /, '') ||
					'That didn’t go through. Try again.'
			);
		}
	};

	// The buttons go when it is answered: keep the person's place.
	const wasFocused = useRef(false);
	useEffect(() => {
		if (!resolved) {
			wasFocused.current = focused;
		} else if (wasFocused.current) {
			wasFocused.current = false;
			root.current?.focus({ preventScroll: true });
		}
	}, [resolved, focused]);

	// Registered only while this card has focus, so the newest handler for the
	// shared bindings is always the card the person is on. A focused button
	// already has Enter and Space; the letters must not act behind it.
	const byKey = (allow: boolean) => {
		if (!(document.activeElement instanceof HTMLButtonElement)) void decide(allow);
	};
	useCommands(
		{
			'companion.permission-allow': () => byKey(true),
			'companion.permission-deny': () => byKey(false),
		},
		{ enabled: focused && live }
	);

	if (resolved) {
		const got = verdict(resolved.outcome);
		return (
			<section
				ref={root}
				tabIndex={-1}
				aria-label="Request, answered"
				className={cn('cvw-need done', touch && 'cvw-touch')}
				data-request={ask.id}
			>
				<p className="cvw-done">
					<Answer ask={ask} resolved={resolved} />
				</p>
				{mine !== null && got !== mine && (
					<p className="cvw-why">
						<Info aria-hidden="true" />
						<span>Your “{mine ? 'Allow once' : 'Deny'}” arrived too late and was not used.</span>
					</p>
				)}
			</section>
		);
	}

	const inDiff = ask.diffs.some((d) => d.path === ask.target);
	return (
		<section
			ref={root}
			// biome-ignore lint/a11y/noNoninteractiveTabindex: the target for A and D
			tabIndex={0}
			aria-labelledby={`${id}h`}
			aria-busy={sending}
			className={cn('cvw-need', touch && 'cvw-touch')}
			data-request={ask.id}
			data-open-request={live ? '' : undefined}
			{...(live ? focusMarkerProps('permission-card') : {})}
			onFocus={() => setFocused(true)}
			onBlur={(e) => setFocused(e.currentTarget.contains(e.relatedTarget))}
		>
			<h3 id={`${id}h`}>{heading(ask)}</h3>
			{ask.target && !inDiff && (
				<div className="cvw-box">
					<pre className={cn('cvw-cmd', ask.kind === 'execute' && 'shell')}>
						{visible(ask.target)}
					</pre>
				</div>
			)}
			{ask.diffs.map((d, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: one request's changes never reorder, and two may be to one file
				<Change key={i} diff={d} />
			))}
			<dl className="cvw-facts">
				{ask.claim && (
					<>
						<dt>{engineName(ask.engine)} says</dt>
						<dd>“{visible(ask.claim)}”</dd>
					</>
				)}
				{ask.cwd && (
					<>
						<dt>Folder</dt>
						<dd>
							<code>{visible(ask.cwd)}</code>
						</dd>
					</>
				)}
				{ask.askedAt && (
					<>
						<dt>Waiting</dt>
						<dd>
							<Waiting since={ask.askedAt} />
						</dd>
					</>
				)}
			</dl>
			{blocked && (
				<p className="cvw-why">
					<Lock aria-hidden="true" />
					<span>{blocked}</span>
				</p>
			)}
			{failed && (
				<p className="cvw-why bad" role="alert">
					<Info aria-hidden="true" />
					<span>{failed}</span>
				</p>
			)}
			{(live || onOpen) && (
				<div className="cvw-acts">
					{live && (
						<>
							<Btn look="main" off={sending} onClick={() => void decide(true)}>
								Allow once{' '}
								{!touch && (
									<span aria-hidden="true" className="key">
										A
									</span>
								)}
							</Btn>
							<Btn off={sending} onClick={() => void decide(false)}>
								Deny{' '}
								{!touch && (
									<span aria-hidden="true" className="key">
										D
									</span>
								)}
							</Btn>
						</>
					)}
					{onOpen && (
						<Btn look="ghost" className="wide" onClick={onOpen}>
							Open conversation
						</Btn>
					)}
				</div>
			)}
		</section>
	);
}
