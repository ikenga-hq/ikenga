import { useCallback, useEffect, useRef, useState } from 'react';
import type { pdfjs } from 'react-pdf';
import { findAll, lookFor, type PageText, type Progress, readPage } from './find';

export type PdfFile = Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>;

const TYPING_MS = 200;

export interface Find extends Progress {
	/** Looking, or stopped before the end. */
	state: 'idle' | 'looking' | 'stopped' | 'done';
	/** The one stood at, among `matches`. */
	at: number;
}

const IDLE: Find = { state: 'idle', matches: [], pages: 0, done: false, text: true, at: -1 };

/** `page`: the one looked at, where the first match is wanted from. */
export function useFind(pdf: PdfFile | null, words: string, page: () => number) {
	const [find, setFind] = useState(IDLE);
	const stopper = useRef<AbortController | null>(null);
	const texts = useRef(new Map<number, Promise<PageText>>());

	// biome-ignore lint/correctness/useExhaustiveDependencies: another file, other texts
	useEffect(() => {
		texts.current = new Map();
	}, [pdf]);

	useEffect(() => {
		const re = lookFor(words);
		if (!pdf || !re) return setFind(IDLE);
		const stop = new AbortController();
		stopper.current = stop;
		const kept = texts.current;
		const textOf = (n: number) => {
			let text = kept.get(n);
			if (!text) {
				text = pdf.getPage(n).then(async (p) => readPage((await p.getTextContent()).items));
				kept.set(n, text);
			}
			return text;
		};
		const from = page();
		const t = setTimeout(() => {
			setFind({ ...IDLE, state: 'looking' });
			const say = (p: Progress) => {
				if (stop.signal.aborted) return;
				setFind((was) => {
					let { at } = was;
					// From where one is; when nothing comes after that, from the start.
					if (at === -1) at = p.matches.findIndex((m) => m.page >= from);
					if (at === -1 && p.done && p.matches.length > 0) at = 0;
					return { ...p, state: p.done ? 'done' : 'looking', at };
				});
			};
			void findAll(pdf.numPages, textOf, re, say, stop.signal);
		}, TYPING_MS);
		return () => {
			clearTimeout(t);
			stop.abort();
		};
	}, [pdf, words, page]);

	const step = useCallback((by: 1 | -1) => {
		setFind((f) => {
			const n = f.matches.length;
			if (n === 0) return f;
			return { ...f, at: f.at === -1 ? (by === 1 ? 0 : n - 1) : (f.at + by + n) % n };
		});
	}, []);
	const stop = useCallback(() => {
		stopper.current?.abort();
		setFind((f) => {
			if (f.state !== 'looking') return f;
			return { ...f, state: 'stopped', at: f.at === -1 && f.matches.length > 0 ? 0 : f.at };
		});
	}, []);
	return { find, step, stop };
}
