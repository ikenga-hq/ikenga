// Text the person typed that isn't stored yet, kept through a closed tab or a
// restart. It lives here only until its save is confirmed.

const PREFIX = 'ikenga.unsaved.';

export function keepText(key: string, value: unknown): void {
	try {
		localStorage.setItem(PREFIX + key, JSON.stringify(value));
	} catch {
		// Storage is full or off: what is on screen is still there to copy.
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

export function forgetText(key: string): void {
	try {
		localStorage.removeItem(PREFIX + key);
	} catch {
		// Nothing was kept, then.
	}
}
