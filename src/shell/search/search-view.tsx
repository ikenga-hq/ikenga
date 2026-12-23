// ⌘K: sessions, files, artifacts, actions and settings in one list.
//
// The keys belong to the text field throughout: arrows move the highlight,
// Enter opens it, ⌘/Ctrl+Enter opens it beside this pane, Shift+Enter starts a
// session on the typed text. Tab reaches the buttons under the list.

import { Command, useCommandState } from 'cmdk';
import { ArrowRight, Search } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { useFocusTrap } from '@/lib/a11y/focus';
import { eventMatchesCombo, formatKeyLabel, isMacPlatform } from '@/lib/keymap/platform';
import type { PaletteActionsOptions } from '@/shell/palette-actions';
import { useConversationsEnabled } from '@/shell/conversations/store';
import { type GroupId, marked, readSearchText } from './match';
import { startSession } from './open';
import { type Group, type Hit, type Results, useHasFolder, useResults } from './results';

const NAMES: Readonly<Record<GroupId, readonly [one: string, many: string]>> = {
	sessions: ['session', 'sessions'],
	conversations: ['conversation', 'conversations'],
	messages: ['message', 'messages'],
	files: ['file', 'files'],
	artifacts: ['artifact', 'artifacts'],
	actions: ['action', 'actions'],
	settings: ['setting', 'settings'],
};
const LOOKING: Partial<Record<GroupId, string>> = {
	sessions: 'Reading sessions…',
	conversations: 'Reading conversations…',
	messages: 'Searching messages…',
	files: 'Searching files…',
	artifacts: 'Reading artifacts…',
};
const ORDER: readonly GroupId[] = [
	'sessions',
	'conversations',
	'messages',
	'files',
	'artifacts',
	'actions',
	'settings',
];
/** Long enough that typing isn't talked over. */
const ANNOUNCE_AFTER_MS = 500;

const KBD = 'shrink-0 font-mono text-xs text-muted-foreground';
const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring';

/** "7 results: 1 session, 6 files. Still searching files." */
export function countText({ groups, pending, troubles }: Results): string {
	const shown = groups.reduce((n, g) => n + g.hits.length, 0);
	const parts = groups.map((g) => {
		const n = g.hits.length;
		const name = NAMES[g.id][n === 1 ? 0 : 1];
		if (g.atLeast) return `${n} of more than ${g.total} ${name}`;
		return g.total > n ? `${n} of ${g.total} ${name}` : `${n} ${name}`;
	});
	const out = [
		shown === 0
			? pending.length > 0
				? ''
				: 'No results.'
			: `${shown} ${shown === 1 ? 'result' : 'results'}: ${parts.join(', ')}.`,
		...pending.map((id) => LOOKING[id]?.replace('…', '.') ?? ''),
		...troubles.map((t) => `${t.what}.`),
	];
	return out.filter(Boolean).join(' ');
}

/** Where the groups go. One that arrives late (files always do) goes in after
 *  the group being looked at, so the highlighted row stays where it is. */
export function placeLate(
	placed: readonly GroupId[],
	present: readonly GroupId[],
	looking: GroupId | null
): GroupId[] {
	const out = [...placed];
	for (const id of present) {
		if (out.includes(id)) continue;
		const before = out.filter((o) => ORDER.indexOf(o) < ORDER.indexOf(id));
		const own = before.length ? out.indexOf(before[before.length - 1]!) + 1 : 0;
		out.splice(Math.max(own, looking ? out.indexOf(looking) + 1 : 0), 0, id);
	}
	return out;
}

function Marked({ text, query, phrase }: { text: string; query: string; phrase?: boolean }) {
	return marked(text, query, phrase).map((part, i) =>
		part.hit ? (
			// biome-ignore lint/suspicious/noArrayIndexKey: pieces of one string, in order
			<strong key={i} className="font-semibold text-[var(--achievement-text)]">
				{part.text}
			</strong>
		) : (
			part.text
		)
	);
}

/** The line of a message, marked where the server found the words. */
function Pieces({ pieces }: { pieces: NonNullable<Hit['pieces']> }) {
	return pieces.map((p, i) =>
		p.hit ? (
			// biome-ignore lint/suspicious/noArrayIndexKey: pieces of one string, in order
			<strong key={i} className="font-semibold text-[var(--achievement-text)]">
				{p.text}
			</strong>
		) : (
			p.text
		)
	);
}

function Row({ hit, query, mac }: { hit: Hit; query: string; mac: boolean }) {
	const selected = useCommandState((s) => s.value === hit.id);
	return (
		<Command.Item
			value={hit.id}
			disabled={hit.disabled}
			onSelect={hit.run}
			// The keys shown on the row are for the eye; the field describes them.
			aria-label={[hit.label, hit.detail].filter(Boolean).join(', ')}
			className="flex h-[38px] cursor-pointer items-center gap-3 rounded-[var(--radius-sm)] px-2.5 text-[13px] text-foreground aria-selected:bg-[var(--bg-raised)] data-[disabled=true]:cursor-not-allowed data-[disabled=true]:text-muted-foreground"
		>
			<span className="flex w-4 shrink-0 justify-center">{hit.mark}</span>
			<span className="max-w-[70%] shrink-0 truncate">
				{hit.pieces ? (
					<Pieces pieces={hit.pieces} />
				) : (
					<Marked text={hit.label} query={query} phrase={hit.phrase} />
				)}
			</span>
			<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{hit.detail}</span>
			{hit.shortcut && (
				<kbd aria-hidden className={KBD}>
					{hit.shortcut}
				</kbd>
			)}
			{selected && (
				<span
					aria-hidden
					className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
				>
					{hit.verb}
					<kbd className={KBD}>{formatKeyLabel('enter', { mac })}</kbd>
					{hit.beside && (
						<>
							<span className="ml-2">Beside</span>
							<kbd className={KBD}>{formatKeyLabel('mod+enter', { mac })}</kbd>
						</>
					)}
				</span>
			)}
		</Command.Item>
	);
}

function GroupRows({ group, query, mac }: { group: Group; query: string; mac: boolean }) {
	const count = group.atLeast
		? `${group.hits.length} of more than ${group.total}`
		: group.total > group.hits.length
			? `${group.hits.length} of ${group.total}`
			: null;
	return (
		<Command.Group
			data-search-group={group.id}
			heading={
				<span className="flex items-baseline justify-between px-2.5 pb-1 pt-3 text-xs text-muted-foreground">
					<span className="font-semibold">{group.title}</span>
					{count && <span>{count}</span>}
				</span>
			}
		>
			{group.hits.map((hit) => (
				<Row key={hit.id} hit={hit} query={query} mac={mac} />
			))}
		</Command.Group>
	);
}

function Body({ options }: { options: PaletteActionsOptions }) {
	const [raw, setRaw] = useState('');
	const search = readSearchText(raw);
	const { only, text } = search;
	const results = useResults(search, options);
	const { pending, troubles } = results;
	const hasFolder = useHasFolder();
	const conversationsOn = useConversationsEnabled();
	const selected = useCommandState((s) => s.value);
	const mac = isMacPlatform();
	const inputRef = useRef<HTMLInputElement | null>(null);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const hintId = useId();
	useFocusTrap(rootRef, { enabled: true });

	const present = results.groups.map((g) => g.id);
	const [placed, setPlaced] = useState<{ raw: string; order: GroupId[] }>({ raw, order: present });
	let order = placed.order;
	// With nothing typed the order never changes; nobody is part-way through.
	if (placed.raw !== raw || text === '') order = present;
	else if (present.some((id) => !order.includes(id))) {
		const at = results.groups.find((g) => g.hits.some((h) => h.id === selected));
		order = placeLate(order, present, at?.id ?? null);
	}
	if (placed.raw !== raw || placed.order.join() !== order.join()) setPlaced({ raw, order });
	const groups = order.flatMap((id) => results.groups.find((g) => g.id === id) ?? []);

	// cmdk loses track of the highlighted row when the list changes under it, so
	// what the field points at is read from the list after every change.
	const [activeId, setActiveId] = useState<string>();
	useLayoutEffect(() => {
		const row = rootRef.current?.querySelector('[role="option"][aria-selected="true"]');
		setActiveId(row?.id);
	});

	const announce = countText({ groups, pending, troubles });
	const [spoken, setSpoken] = useState('');
	useEffect(() => {
		const t = setTimeout(() => setSpoken(announce), ANNOUNCE_AFTER_MS);
		return () => clearTimeout(t);
	}, [announce]);

	const start = () => {
		if (!text) return;
		options.close();
		setTimeout(() => void startSession(text), 0);
	};

	function onKeyDown(e: KeyboardEvent) {
		if (e.nativeEvent.isComposing || e.target !== inputRef.current) {
			// On a button Enter presses the button, not the highlighted row.
			if (e.key === 'Enter' && e.target !== inputRef.current) e.stopPropagation();
			return;
		}
		if (eventMatchesCombo(e.nativeEvent, 'shift+enter', mac)) {
			e.preventDefault();
			start();
		} else if (eventMatchesCombo(e.nativeEvent, 'mod+enter', mac)) {
			e.preventDefault();
			const hit = groups.flatMap((g) => g.hits).find((h) => h.id === selected);
			if (hit && !hit.disabled) (hit.beside ?? hit.run)();
		}
	}

	const narrow = (prefix: string) => {
		setRaw(only && raw.trimStart()[0] === prefix ? text : `${prefix}${text}`);
		inputRef.current?.focus();
	};
	const nothing = groups.length === 0;

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: catches the field's keys on their way to the list
		<div ref={rootRef} onKeyDown={onKeyDown} className="flex min-h-0 flex-col">
			<div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-border px-[18px]">
				<Search aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
				<Command.Input asChild value={raw} onValueChange={setRaw}>
					<input
						ref={inputRef}
						// biome-ignore lint/a11y/noAutofocus: opened to be typed in
						autoFocus
						placeholder="Go to anything"
						aria-describedby={hintId}
						aria-activedescendant={activeId}
						className="min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground"
					/>
				</Command.Input>
				<span className="shrink-0 text-[13px] text-muted-foreground" data-search-status="">
					{pending[0] ? LOOKING[pending[0]] : text && conversationsOn && (!only || only === 'sessions')
							? 'This project, every conversation'
							: 'This project'}
				</span>
			</div>
			<p id={hintId} className="sr-only">
				Enter opens. {mac ? 'Command' : 'Control'} Enter opens in a new pane beside this one. Shift
				Enter starts a session with what you typed. Start with a greater-than sign for actions only,
				an at sign for sessions and conversations, or a slash for files.
			</p>
			<div role="status" className="sr-only" data-testid="search-count">
				{spoken}
			</div>

			<Command.List
				label="Results"
				className={cn('max-h-[min(60vh,560px)] overflow-y-auto px-2', !nothing && 'pb-2.5')}
			>
				{groups.map((g) => (
					<GroupRows key={g.id} group={g} query={text} mac={mac} />
				))}
			</Command.List>

			{nothing && (
				<p
					className="px-[18px] py-6 text-[13px] text-muted-foreground"
					data-testid="search-nothing"
				>
					{only === 'files' && !hasFolder
						? 'This project has no folder, so there are no files to search.'
						: pending[0]
							? LOOKING[pending[0]]
							: troubles.length > 0
								? 'Nothing else to show.'
								: text
									? `Nothing matches “${text}”.`
									: only === 'files'
										? 'No files opened yet. Type part of a name to find one.'
										: 'Type to find a session, a file, an artifact or an action.'}
				</p>
			)}

			{troubles.map((t) => (
				<div
					key={t.what}
					role="alert"
					className="flex items-start gap-3 border-t border-border px-[18px] py-2.5 text-[13px]"
				>
					<div className="min-w-0 flex-1">
						<p className="text-foreground">{t.what}</p>
						{t.why && (
							<p className="line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
								{t.why}
							</p>
						)}
					</div>
					<button
						type="button"
						onClick={t.retry}
						className={cn(
							'shrink-0 rounded-[var(--radius-xs)] px-1 text-[13px] text-foreground underline underline-offset-2',
							FOCUS
						)}
					>
						Try again
					</button>
				</div>
			))}

			{text && (
				<button
					type="button"
					onClick={start}
					data-testid="search-start"
					className={cn(
						'flex h-11 shrink-0 items-center gap-3 border-t border-border px-[18px] text-left text-[13px] text-foreground hover:bg-[var(--bg-raised)]',
						FOCUS
					)}
				>
					<ArrowRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1 truncate">Start a session with “{text}”</span>
					<kbd aria-hidden className={KBD}>
						{formatKeyLabel('shift+enter', { mac })}
					</kbd>
				</button>
			)}

			<div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-[18px] py-2">
				{(
					[
						['>', 'actions', 'Actions only'],
						['@', 'sessions', 'Sessions only'],
						['/', 'files', 'Files only'],
					] as const
				).map(([prefix, id, label]) => (
					<FootButton
						key={prefix}
						cap={prefix}
						label={label}
						pressed={only === id}
						onClick={() => narrow(prefix)}
					/>
				))}
				<span className="flex-1" />
				<FootButton cap="esc" label="Close" onClick={options.close} />
			</div>
		</div>
	);
}

function FootButton({
	cap,
	label,
	pressed,
	onClick,
}: {
	cap: string;
	label: string;
	pressed?: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			aria-pressed={pressed}
			className={cn(
				'flex h-7 items-center gap-1.5 rounded-[var(--radius-xs)] px-1 text-xs hover:text-foreground',
				pressed ? 'text-foreground' : 'text-muted-foreground',
				FOCUS
			)}
		>
			<kbd
				aria-hidden
				className={cn(
					'rounded border px-1.5 py-px font-mono text-xs text-foreground',
					pressed ? 'border-[var(--edge)] bg-[var(--bg-raised)]' : 'border-border'
				)}
			>
				{cap}
			</kbd>
			{label}
		</button>
	);
}

export function SearchView(options: PaletteActionsOptions) {
	return (
		<Command label="Go to anything" shouldFilter={false} className="flex min-h-0 flex-col">
			<Body options={options} />
		</Command>
	);
}
