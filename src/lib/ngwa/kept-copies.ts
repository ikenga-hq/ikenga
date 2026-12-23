// "Keep both": two copies of one thing that someone has looked at and wants.
// Remembered by what the two copies are, so a changed copy asks again.

import { create } from 'zustand';
import type { ScopeConflict } from '@/shell/ngwa/ngwa-scope-model';

const LS_KEPT = 'ikenga:ngwa:kept-copies';

export function copiesKey(c: ScopeConflict): string {
	return [c.shadowed.path, c.personal.version ?? '', c.shadowPath, c.project?.version ?? ''].join(
		'|'
	);
}

function load(): string[] {
	try {
		const v: unknown = JSON.parse(localStorage.getItem(LS_KEPT) ?? '[]');
		return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
	} catch {
		return [];
	}
}

export const useKeptCopies = create<{ kept: string[]; keep: (key: string) => void }>(
	(set, get) => ({
		kept: load(),
		keep: (key) => {
			const kept = [...new Set([...get().kept, key])];
			set({ kept });
			try {
				localStorage.setItem(LS_KEPT, JSON.stringify(kept));
			} catch {
				// kept for this run only
			}
		},
	})
);
