// A conversation as it happened: each turn headed by its prompt, the work down
// one column, and a rule with the time and cost at its end
// (docs/chat/design/README.md). Pure: everything it shows comes from `view`.

import { ArrowDown, RefreshCw } from 'lucide-react';
import {
	memo,
	useCallback,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react';

import { Announcer } from './announce';
import { AskCard } from './ask-card';
import type { SessionView, TimelineProps, Turn, TurnItem } from './contract';
import './conversation.css';
import { engineName } from './engine-logo';
import { markFound } from './found';
import { Ending, Item, Prompt, SendingPrompt } from './items';
import { isBetweenTurns } from './model';
import { QuestionCard } from './question-card';
import { StateMark } from './state-mark';
import { TimelineContext, type TimelineShared } from './timeline-context';
import { type ReadingPlace, type Row, WindowList, type WindowListHandle } from './window-list';

type TimelineRow = Row &
	(
		| { kind: 'prompt' | 'end'; turn: Turn }
		| { kind: TurnItem['type']; item: TurnItem }
		| { kind: 'earlier' | 'later' | 'waiting' }
		| { kind: 'sending'; text: string }
	);

/** Where each conversation was being read, while the app is open. */
const places = new Map<string, ReadingPlace>();
function placeIn(sessionId: string): ReadingPlace {
	let place = places.get(sessionId);
	if (!place) {
		place = { at: null };
		places.set(sessionId, place);
	}
	return place;
}

/** Heights before a row has been drawn; only the scrollbar shows a bad one. */
function guess(item: TurnItem): number {
	switch (item.type) {
		case 'text':
			return 40 + Math.ceil(item.text.length / 70) * 24;
		case 'edit':
			return 80 + 20 * Math.min(12, item.step.diffs[0]?.newText.split('\n').length ?? 0);
		case 'command':
			return 90 + 19 * Math.min(12, (item.step.output?.split('\n').length ?? 0) + 1);
		case 'ask':
		case 'question':
			return item.type === 'ask' && item.ask.resolved ? 60 : 240;
		case 'files':
			return 180;
		default:
			return 42;
	}
}

const rowsOf = new WeakMap<Turn, TimelineRow[]>();

/** A turn's rows. The same turn gives the same rows, so they don't redraw. */
function turnRows(turn: Turn): TimelineRow[] {
	const known = rowsOf.get(turn);
	if (known) return known;
	const rows: TimelineRow[] = [];
	if (turn.prompt) {
		const lines = Math.ceil(turn.prompt.text.length / 80);
		rows.push({ key: `p:${turn.id}`, kind: 'prompt', guess: 70 + lines * 22, turn });
	}
	for (const item of turn.items) {
		rows.push({ key: item.key, kind: item.type, guess: guess(item), item } as TimelineRow);
	}
	if (turn.end && !isBetweenTurns(turn)) {
		rows.push({ key: `end:${turn.id}`, kind: 'end', guess: 50, turn });
	}
	rowsOf.set(turn, rows);
	return rows;
}

/** The request that waits for an answer, if there is one. */
export function openRequest(view: SessionView): { key: string; id: string } | null {
	for (const turn of view.turns.slice(-2)) {
		for (const item of turn.items) {
			if (item.type === 'ask' && !item.ask.resolved) return { key: item.key, id: item.ask.id };
			if (item.type === 'question' && !item.question.resolved) {
				return { key: item.key, id: item.question.id };
			}
		}
	}
	return null;
}

/** Why this person can't answer, or `null`. */
function blockedReason(view: SessionView, kind: 'ask' | 'question', noRow: boolean): string | null {
	const { can, problem } = view;
	// Its answer may be in the messages after these.
	if (view.past) return 'Jump to the latest messages to see whether this was answered.';
	if (problem) return 'Not connected. You can answer when the connection is back.';
	if (!can) return 'Still connecting.';
	if (can.reason === 'share_read_only') return 'Only the owner can answer in a shared project.';
	if (kind === 'question') return can.send ? null : 'This device can only read. Answer on another.';
	// What may change the mode may approve: a looser mode answers in advance.
	if (!can.set_mode) {
		return can.send
			? 'This device can send messages but not approve. Answer on another.'
			: 'This device can only read. Answer on another.';
	}
	return noRow ? 'This request can’t be answered from here.' : null;
}

/** What the engine is doing when nothing on screen shows it. */
function waitingFor(view: SessionView, engine: string): string | null {
	const name = engineName(engine);
	if (view.state === 'starting') return `Starting ${name}`;
	if (view.state !== 'running' || view.problem) return null;
	const item = view.turns.at(-1)?.items.at(-1);
	if (item?.type === 'text' && item.streaming) return null;
	if ((item?.type === 'command' || item?.type === 'subagent') && item.step.state === 'running') {
		return null;
	}
	if (item?.type === 'steps' && item.steps.at(-1)?.state === 'running') return null;
	return `${name} is thinking`;
}

const Request = memo(function Request({
	item,
	blocked,
	view,
	touch,
}: {
	item: Extract<TurnItem, { type: 'ask' | 'question' }>;
	blocked: string | null;
	view: { current: SessionView };
	touch: boolean;
}) {
	return (
		<div className="tl-ask">
			{item.type === 'ask' ? (
				<>
					{item.ask.incomplete && !item.ask.resolved && (
						<p className="tl-warn" role="note">
							This is not all of the request: it is too long to show here in full. Look at it on the
							computer before you allow it.
						</p>
					)}
					<AskCard
						ask={item.ask}
						blocked={blocked}
						onDecide={(allow) => view.current.actions.decide(item.ask, allow)}
						touch={touch}
					/>
				</>
			) : (
				<QuestionCard
					question={item.question}
					blocked={blocked}
					onAnswer={(answers) => view.current.actions.answer(item.question, answers)}
					touch={touch}
				/>
			)}
		</div>
	);
});

function More({
	which,
	load,
	failed,
}: {
	which: 'Earlier' | 'Later';
	load: () => void;
	failed: boolean;
}) {
	return (
		<div className="tl-say">
			<span className="tl-gl">
				{failed ? (
					<RefreshCw size={15} aria-hidden />
				) : (
					<StateMark state="reconnecting" word={false} />
				)}
			</span>
			{failed ? (
				<>
					<span>{which} messages couldn’t be loaded.&nbsp;</span>
					<button type="button" className="tl-btn" onClick={load}>
						Try again
					</button>
				</>
			) : (
				<span>Loading {which.toLowerCase()} messages</span>
			)}
		</div>
	);
}

/** For the conversation's own keys (`conversation.tsx`). */
export interface TimelineHandle {
	toRequest(): void;
	turn(step: 1 | -1): void;
	focus(): void;
}

export function Timeline({
	view,
	touch,
	onOpenFiles,
	handle,
}: TimelineProps & { handle?: React.Ref<TimelineHandle> }) {
	const list = useRef<WindowListHandle>(null);
	const latest = useRef(view);
	latest.current = view;
	const open = useRef(onOpenFiles);
	open.current = onOpenFiles;
	const [place, setPlace] = useState<'end' | 'away' | 'needs'>('end');
	const [failed, setFailed] = useState(false);
	const failedNow = useRef(false);
	const [failedLater, setFailedLater] = useState(false);
	const failedLaterNow = useRef(false);

	const { sending } = view;
	const past = view.past ?? null;
	const { turns, hasEarlier } = past ?? view;
	const engine = view.session?.engine_id ?? '';
	const sharedKey = view.session?.account === 'shared';
	const cwd = view.session?.cwd ?? null;
	const sessionId = view.session?.id ?? '';
	const waiting = waitingFor(view, engine);

	const shared = useMemo<TimelineShared>(
		() => ({
			sessionId,
			engine,
			sharedKey,
			cwd,
			openFiles: (files, index) => open.current(files, index),
			kept: new Map(),
			hold: () => list.current?.hold(),
		}),
		[sessionId, engine, sharedKey, cwd]
	);

	const rows = useMemo<TimelineRow[]>(() => {
		const all: TimelineRow[] = [];
		if (hasEarlier) all.push({ key: 'earlier', kind: 'earlier', guess: 42 });
		for (const turn of turns) all.push(...turnRows(turn));
		if (past) {
			all.push({ key: 'later', kind: 'later', guess: 42 });
			return all;
		}
		for (const p of sending) {
			all.push({ key: `sending:${p.clientId}`, kind: 'sending', guess: 90, text: p.text });
		}
		if (waiting) all.push({ key: 'waiting', kind: 'waiting', guess: 34 });
		return all;
	}, [turns, sending, hasEarlier, waiting, past]);

	const load = useCallback((again = false) => {
		const shown = latest.current.past ?? latest.current;
		if (!shown.hasEarlier || (failedNow.current && !again)) return;
		if (failedNow.current) {
			failedNow.current = false;
			setFailed(false);
		}
		shown.loadEarlier().catch(() => {
			failedNow.current = true;
			setFailed(true);
		});
	}, []);

	const loadLater = useCallback((again = false) => {
		if (failedLaterNow.current && !again) return;
		failedLaterNow.current = false;
		setFailedLater(false);
		latest.current.past?.loadLater().catch(() => {
			failedLaterNow.current = true;
			setFailedLater(true);
		});
	}, []);
	const nearEnd = useCallback(() => loadLater(), [loadLater]);

	// Bring what was looked for into view: a long message can start far above it.
	const onAim = useCallback((el: HTMLElement) => {
		const words = latest.current.goal?.words ?? '';
		const row = el.querySelector<HTMLElement>('[data-turn]') ?? el;
		const box = el.closest('.tl-scroll');
		const at = markFound(row, words)?.getBoundingClientRect?.();
		if (!box || !at) return;
		const { top, height } = box.getBoundingClientRect();
		if (at.bottom > top + height * 0.7) box.scrollTop += at.top - top - height * 0.3;
	}, []);

	const onPlace = useCallback((atEnd: boolean) => {
		if (latest.current.past) {
			setPlace(openRequest(latest.current) ? 'needs' : 'away');
			return;
		}
		const request = atEnd ? null : openRequest(latest.current);
		const off = request && list.current?.where(request.key) !== 'here';
		setPlace(atEnd ? 'end' : off ? 'needs' : 'away');
	}, []);

	const toRequest = useCallback(() => {
		const request = openRequest(latest.current);
		if (!request) return false;
		const go = () =>
			list.current?.toRow(request.key, (el) => {
				// Its first control: the card itself for an approval, a choice for a
				// question.
				const first = el.querySelector<HTMLElement>('[tabindex="0"], input, textarea, button');
				first?.focus({ preventScroll: true });
			});
		const { past } = latest.current;
		if (past) {
			past.leave();
			// Once the newest rows are there.
			requestAnimationFrame(go);
		} else go();
		return true;
	}, []);

	useImperativeHandle(
		handle,
		() => ({
			toRequest,
			turn(step) {
				const { turns } = latest.current.past ?? latest.current;
				const prompts = turns.flatMap((t) => (t.prompt ? [`p:${t.id}`] : []));
				const key = list.current?.next(prompts, step);
				if (key) {
					list.current?.toRow(key, (el) =>
						el.querySelector<HTMLElement>('[data-turn]')?.focus({ preventScroll: true })
					);
				} else if (step > 0 && !latest.current.past) list.current?.toEnd();
			},
			focus: () => list.current?.focus(),
		}),
		[toRequest]
	);

	// What the person just sent is what they want to see.
	const sent = sending.length;
	const before = useRef(sent);
	useLayoutEffect(() => {
		if (sent > before.current) list.current?.toEnd();
		before.current = sent;
	}, [sent]);

	const lastTurn = past ? null : turns.findLast((t) => !isBetweenTurns(t));
	const maySend = !!view.can?.send && !view.problem && !sent && view.state !== 'running';

	const onSend = useCallback(
		(text: string, files: Parameters<SessionView['actions']['send']>[1]) => {
			latest.current.actions.send(text, files);
		},
		[]
	);

	const render = (row: TimelineRow) => {
		switch (row.kind) {
			case 'earlier':
				return <More which="Earlier" load={() => load(true)} failed={failed} />;
			case 'later':
				return <More which="Later" load={() => loadLater(true)} failed={failedLater} />;
			case 'waiting':
				return (
					<div className="tl-say">
						<span className="tl-gl">
							<StateMark state="running" />
						</span>
						<span>{waiting}</span>
					</div>
				);
			case 'sending':
				return <SendingPrompt text={row.text} />;
			case 'prompt':
				return <Prompt prompt={row.turn.prompt!} />;
			case 'end':
				return <Ending turn={row.turn} onSend={row.turn === lastTurn && maySend ? onSend : null} />;
			case 'ask':
			case 'question': {
				const item = row.item as Extract<TurnItem, { type: 'ask' | 'question' }>;
				const noRow = item.type === 'ask' && item.ask.notificationId === null;
				return (
					<Request
						item={item}
						blocked={blockedReason(view, item.type, noRow)}
						view={latest}
						touch={touch}
					/>
				);
			}
			default:
				return <Item item={row.item} />;
		}
	};

	return (
		<TimelineContext.Provider value={shared}>
			<div className="tl-list">
				<WindowList
					label="Messages"
					rows={rows}
					render={render}
					handle={list}
					onNearTop={load}
					onPlace={onPlace}
					place={sessionId ? placeIn(sessionId) : undefined}
					aim={view.goal}
					onAim={onAim}
					onNearEnd={past ? nearEnd : undefined}
				/>
				{place !== 'end' && (
					<button
						type="button"
						className="tl-btn tl-jump"
						data-needs={place === 'needs' || undefined}
						onClick={() => {
							if (place === 'needs' && toRequest()) return;
							past?.leave();
							list.current?.toEnd();
						}}
					>
						{place === 'needs' ? (
							<StateMark state="needs_you" />
						) : (
							<ArrowDown size={16} aria-hidden />
						)}
						{place === 'needs' ? `${engineName(engine)} needs you` : 'Jump to latest'}
					</button>
				)}
				<Announcer view={view} engine={engine} />
			</div>
		</TimelineContext.Provider>
	);
}
