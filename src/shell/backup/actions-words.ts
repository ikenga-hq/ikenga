// What a restore changes in someone's own shortcuts and actions, in words. A command from a
// backup may be somebody else's, so whatever could hide a part of it is made visible.

import { builtinActions } from '@/lib/actions/registry';
import { formatKeyLabel } from '@/lib/keymap/platform';
import type { RestoredAction, RestoredKey, RestoredKeyChange } from '@/lib/tauri-cmd';

/** A piece of a text as it is, or the name of a sign that nobody would see. */
export type Seen = { text: string } | { sign: string };

const UNSEEN = new RegExp(
	[
		'\\r\\n',
		// Signs that steer, or that have no picture.
		'[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}]',
		'[\\p{Default_Ignorable_Code_Point}\\u2800]',
		// Another blank than the usual, and more of those than anyone would count.
		'(?! )\\p{Zs}',
		' {4,}',
	].join('|'),
	'gu'
);

function signName(found: string): string {
	if (found === '\n' || found === '\r\n') return 'new line';
	if (found === '\t') return 'tab';
	if (found.startsWith('    ')) return `${found.length} spaces`;
	return `U+${(found.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;
}

/** All of `text`, in the order it is written. */
export function seen(text: string): Seen[] {
	const all: Seen[] = [];
	let from = 0;
	for (const m of text.matchAll(UNSEEN)) {
		if (m.index > from) all.push({ text: text.slice(from, m.index) });
		all.push({ sign: signName(m[0]) });
		from = m.index + m[0].length;
	}
	if (from < text.length) all.push({ text: text.slice(from) });
	return all;
}

type Run = Record<string, unknown>;
const said = (run: Run, field: string) =>
	typeof run[field] === 'string' ? (run[field] as string) : '';

/** What the action does, and with what. */
export function runWords(run: Run): { does: string; what: string } {
	switch (run.kind) {
		case 'shell':
			return { does: 'Runs', what: said(run, 'command') };
		case 'chi': {
			const to =
				run.target === 'active'
					? 'the agent you are talking to'
					: run.target === 'seat'
						? `the seat ${said(run, 'seat')}`
						: run.target === 'engine'
							? `a new agent (${said(run, 'engineId')})`
							: 'a new agent';
			return { does: `Tells ${to}`, what: said(run, 'prompt') };
		}
		case 'iyke':
			return {
				does: 'Has Ikenga do',
				what: `${said(run, 'method') || 'GET'} ${said(run, 'route')}`,
			};
		case 'skill':
			return { does: 'Starts the skill', what: said(run, 'skill') };
		case 'workflow':
			return { does: 'Starts the workflow', what: said(run, 'workflow') };
		default:
			return { does: 'Opens', what: said(run, 'url') };
	}
}

/** Whether it asks before it runs: only a command can. `null`: there is nothing to ask. */
export function asks(run: Run): boolean | null {
	return run.kind === 'shell' ? run.confirm === true : null;
}

/** What it takes along to an address on the web. */
export function sends(a: RestoredAction): boolean {
	const url = said(a.run, 'url').trim();
	return a.run.kind === 'open' && /^(https?|mailto):/i.test(url) && url.includes('{{');
}

/** `Ctrl+S, only when filesFocus`. */
export function keyWords(k: RestoredKey): string {
	return [
		formatKeyLabel(k.key),
		k.everywhere && 'also when Ikenga isn’t in front',
		k.when && `only when ${k.when}`,
		k.platform && (k.platform === 'mac' ? 'on a Mac' : 'on Windows and Linux'),
	]
		.filter(Boolean)
		.join(', ');
}

/** The name of something of Ikenga’s; of a package, or not known, its id. */
export function commandName(id: string): string {
	return builtinActions().find((a) => a.id === id)?.name ?? id;
}

export function keyChangeWords(k: RestoredKeyChange): string {
	const does = k.name ?? commandName(k.command);
	if (k.removes) return `${keyWords(k)}: no longer ${does}`;
	const now = k.instead_of && ` (now: ${commandName(k.instead_of)})`;
	return `${keyWords(k)}: ${does}${now || ''}`;
}
