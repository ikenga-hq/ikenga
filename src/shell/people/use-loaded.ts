// Reads one list and keeps apart what a page must not mix up: still reading,
// slow, failed with nothing to show, failed with an older list, and read.

import { useCallback, useEffect, useRef, useState } from 'react';

import { parseAccessError } from '@/lib/access/client';

const SLOW_MS = 10_000;

export interface Loaded<T> {
	/** The last list that was read. Kept when a later read fails. */
	data: T | null;
	/** When `data` was read. */
	at: number | null;
	/** Why the latest read failed, or `null` when it worked. */
	error: ReturnType<typeof parseAccessError> | null;
	loading: boolean;
	/** The first read has taken more than ten seconds. */
	slow: boolean;
	reload: () => Promise<void>;
	/** Puts an answered change in the list before the next read. */
	patch: (change: (data: T) => T) => void;
}

interface Kept<T> {
	key: string;
	data: T | null;
	at: number | null;
	error: Loaded<T>['error'];
}

/** `key` names what is read; a new key starts over. `null` reads nothing. */
export function useLoaded<T>(
	key: string | null,
	read: () => Promise<T>,
	everyMs?: number
): Loaded<T> {
	const [kept, setKept] = useState<Kept<T> | null>(null);
	const [loading, setLoading] = useState(false);
	const [slow, setSlow] = useState(false);
	const latest = useRef(0);
	const readRef = useRef(read);
	readRef.current = read;

	const reload = useCallback(async () => {
		if (key === null) return;
		const turn = ++latest.current;
		setLoading(true);
		try {
			const data = await readRef.current();
			if (turn === latest.current) setKept({ key, data, at: Date.now(), error: null });
		} catch (e) {
			if (turn !== latest.current) return;
			const error = parseAccessError(e);
			setKept((k) => ({
				key,
				data: k?.key === key ? k.data : null,
				at: k?.key === key ? k.at : null,
				error,
			}));
		} finally {
			if (turn === latest.current) setLoading(false);
		}
	}, [key]);

	useEffect(() => {
		void reload();
		const timer = everyMs && key !== null ? setInterval(() => void reload(), everyMs) : null;
		return () => {
			latest.current++;
			if (timer) clearInterval(timer);
		};
	}, [reload, everyMs, key]);

	const patch = useCallback((change: (data: T) => T) => {
		// A read already on its way may hold the list from before the change.
		latest.current++;
		setLoading(false);
		setKept((k) => (k?.data ? { ...k, data: change(k.data) } : k));
	}, []);

	const now = kept?.key === key ? kept : null;
	const first = key !== null && now === null;
	useEffect(() => {
		setSlow(false);
		if (!first) return;
		const timer = setTimeout(() => setSlow(true), SLOW_MS);
		return () => clearTimeout(timer);
	}, [first]);

	return {
		data: now?.data ?? null,
		at: now?.at ?? null,
		error: now?.error ?? null,
		loading,
		slow: first && slow,
		reload,
		patch,
	};
}
