// ⌥↑ / ⌥↓ over the dispatch targets, shared by the Companion and Home.

import type { KeyboardEvent } from 'react';
import { queryClient } from '@/lib/query-client';
import { useShellStore } from '@/lib/shell/shell-store';
import type { DetectedAgent } from '@/lib/tauri-cmd';
import { applyTarget, cycleIn } from './seat-actions';
import type { SeatRoster } from './seat-roster';
import { cycleTargets, DETECT_AGENTS_KEY, offeredEngines } from './target-picker';

/** ⌥↑ / ⌥↓ — cycle the dispatch target (D-09 rule 5). Fires anywhere in the
 *  Companion and in Home's instruction box, including the input, but never from another text
 *  field (the New-seat name, a rename). Scoped to those two on
 *  purpose: a global binding would be a `defaults.ts` entry. */
export function onCycleKey(e: KeyboardEvent, roster: SeatRoster): void {
	if (!e.altKey || e.metaKey || e.ctrlKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
	const el = e.target as HTMLElement;
	const isField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
	if (isField && !el.hasAttribute('data-companion-dispatch')) return;
	e.preventDefault();
	const shell = useShellStore.getState();
	const engines = offeredEngines(
		shell.defaultEngineId,
		queryClient.getQueryData<DetectedAgent[]>([...DETECT_AGENTS_KEY])
	);
	const next = cycleIn(
		cycleTargets(roster.seats, roster.unseated, engines),
		shell.companion.activeTarget,
		e.key === 'ArrowDown' ? 1 : -1
	);
	if (next) applyTarget(next);
}
