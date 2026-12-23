// Text the person typed that isn't stored yet, kept through a closed tab or a
// restart. It lives here only until its save is confirmed.

const PREFIX = 'ikenga.unsaved.';

/** False when it couldn't be kept: storage is full or off. What is on screen is
 *  still there to copy. */
export function keepText(key: string, value: unknown): boolean {
	try {
		localStorage.setItem(PREFIX + key, JSON.stringify(value));
		return true;
	} catch {
		return false;
	}
}

/** The keys in use that start with `start`. */
export function keptTextKeys(start: string): string[] {
	try {
		return Object.keys(localStorage)
			.filter((k) => k.startsWith(PREFIX + start))
			.map((k) => k.slice(PREFIX.length));
	} catch {
		return [];
	}
}

export function keptText<T>(key: string): T | null {
	try {
		const raw = localStorage.getItem(PREFIX + key);
		return raw === null ? null : (JSON.parse(raw) as T);
	} catch {
		return null;
	}
}

/** Call `cb` when another window or browser tab changed it. */
export function onKeptText(key: () => string, cb: () => void): () => void {
	// No key: the whole storage was cleared.
	const heard = (e: StorageEvent) => {
		if (e.key === null || e.key === PREFIX + key()) cb();
	};
	window.addEventListener('storage', heard);
	return () => window.removeEventListener('storage', heard);
}

export function forgetText(key: string): void {
	try {
		localStorage.removeItem(PREFIX + key);
	} catch {
		// Nothing was kept, then.
	}
}
