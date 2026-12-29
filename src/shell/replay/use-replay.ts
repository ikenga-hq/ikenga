// Reads a session’s record into steps: all of it once, piece by piece, and then what is added
// while the session goes on. Reading never starts or changes anything.

import { useEffect, useMemo, useRef, useState } from 'react';

import type { ReplayPage } from '@/lib/tauri-cmd';
import { errorText } from '@/shell/settings/section';

import { Entries, type Step, stepsOf } from './model';
import type { Source } from './source';

const POLL_MS = 1500;
/** Looking again would start WSL again: that is for the person to say. */
const GIVES_UP: ReadonlySet<ReplayPage['status']> = new Set([
	'noFolder',
	'noWsl',
	'noDistro',
	'slow',
	'wslFailed',
]);

export interface Replay {
	steps: Step[];
	/** Not all of it has been read yet: how much, from 0 to 1. */
	reading: number | null;
	/** How far into the record. */
	read: number;
	status: ReplayPage['status'];
	keptDays: number;
	beginsLater: boolean;
	/** What was last at work, by its own name. */
	model: string | null;
	/** In dollars, if what was kept of it says so. */
	cost: number | null;
	error: string | null;
	retry: () => void;
}

/** `live`: more can come. */
export function useReplay(source: Source, live: boolean): Replay {
	const sessionId = source.key;
	const [tries, setTries] = useState(0);
	const [state, setState] = useState<
		Omit<Replay, 'steps' | 'cost' | 'retry'> & { entries: Entries; noted: number | null }
	>(() => start(source));
	const liveNow = useRef(live);
	liveNow.current = live;
	const where = useRef(source);
	where.current = source;
	/** How far it has been read, which outlives the end of the session. */
	const read = useRef(unread(source));

	// biome-ignore lint/correctness/useExhaustiveDependencies: `live`: what was written last is read when it ends; `tries`: again
	useEffect(() => {
		let over = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (read.current.of !== sessionId) {
			read.current = unread(source);
		}
		const go = async () => {
			const at = read.current;
			let givesUp = false;
			try {
				for (;;) {
					const page = await where.current.page(at.next);
					if (over) return;
					const { epoch = null } = page;
					if (at.next > 0 && epoch !== at.epoch) {
						// Another log: nothing of the one before is in it.
						Object.assign(at, unread(source), { epoch });
						continue;
					}
					at.epoch = epoch;
					if (page.restarted) at.entries = new Entries(source.agent);
					at.entries.add(page.entries);
					const began = at.next === 0 || page.restarted;
					const stuck = page.next === at.next && !page.restarted;
					at.next = page.next;
					const more = !stuck && page.next < page.size;
					const now = at.entries;
					setState((s) =>
						stuck && s.entries === now && s.reading === null && s.status === page.status && !s.error
							? s
							: {
									entries: now,
									reading: more ? page.next / page.size : null,
									read: page.next,
									status: page.status,
									keptDays: page.keptDays,
									beginsLater: began ? page.beginsLater : s.beginsLater,
									model: page.model ?? (began ? null : s.model),
									noted: page.cost ?? (began ? null : s.noted),
									error: null,
								}
					);
					givesUp = GIVES_UP.has(page.status);
					if (!more) break;
				}
			} catch (e) {
				if (over) return;
				givesUp = where.current.wsl !== null;
				setState((s) => ({ ...s, reading: null, error: errorText(e) }));
			}
			if (!over && liveNow.current && !givesUp) timer = setTimeout(again, POLL_MS);
		};
		const again = () => {
			if (document.visibilityState === 'hidden') timer = setTimeout(again, POLL_MS);
			else void go();
		};
		void go();
		return () => {
			over = true;
			clearTimeout(timer);
		};
	}, [sessionId, live, tries]);

	// Another session begins with nothing of the last one.
	const [of, setOf] = useState(sessionId);
	if (of !== sessionId) {
		setOf(sessionId);
		setState(start(source));
	}

	const { entries, noted, ...rest } = state;
	// The same object goes on being filled, so what is in it is asked by how much that is.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	const steps = useMemo(() => stepsOf(entries.all), [entries, state]);
	const retry = () => {
		setState((s) => (s.status === 'ok' ? s : start(source)));
		setTries((n) => n + 1);
	};
	return { ...rest, steps, cost: entries.cost ?? noted, retry };
}

const unread = (source: Source) => ({
	of: source.key,
	next: 0,
	epoch: null as string | null,
	entries: new Entries(source.agent),
});

function start(source: Source) {
	return {
		entries: new Entries(source.agent),
		reading: 0,
		read: 0,
		status: 'ok' as ReplayPage['status'],
		keptDays: 30,
		beginsLater: false,
		model: null,
		noted: null as number | null,
		error: null,
	};
}

/** The lines in which `text` stands. `null`: nothing is looked for. `size`: grows with the record,
 *  and then what came since is looked through. */
export function useFound(
	source: Source,
	text: string,
	size: number
): { lines: ReadonlySet<number> | null; looking: boolean } {
	const wanted = text.trim();
	const [found, setFound] = useState<{ of: string; lines: ReadonlySet<number> } | null>(null);
	const at = useRef({ of: '', next: 0, lines: new Set<number>() });
	const where = useRef(source);
	where.current = source;
	const of = `${source.key} ${wanted}`;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `size`: see above
	useEffect(() => {
		if (!wanted) return;
		// Shorter than before: it is another record now.
		if (at.current.of !== of || size < at.current.next)
			at.current = { of, next: 0, lines: new Set() };
		const mine = at.current;
		let over = false;
		const timer = setTimeout(async () => {
			try {
				for (;;) {
					const r = await where.current.search(wanted, mine.next);
					if (over) return;
					for (const l of r.lines) mine.lines.add(l);
					const done = r.next >= r.size || r.next === mine.next;
					mine.next = r.next;
					if (done) break;
				}
			} catch {
				// The record is gone meanwhile; the list says so itself.
			}
			if (!over) setFound({ of, lines: new Set(mine.lines) });
		}, 250);
		return () => {
			over = true;
			clearTimeout(timer);
		};
	}, [of, size]);
	if (!wanted) return { lines: null, looking: false };
	const known = found?.of === of;
	return { lines: known ? found.lines : null, looking: !known };
}
