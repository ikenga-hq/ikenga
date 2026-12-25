// What a package may do, in words a person can judge. The exact program, path,
// site or key is always kept beside the sentence: the sentence says what kind
// of thing it is, the value says which one is being allowed.

import type { NgwaPermsSummary } from '@ikenga/contract';
import { isKeptTable } from './kept-tables';

export type PermissionKind =
	| 'shell'
	| 'write'
	| 'net'
	| 'key'
	| 'files'
	| 'data'
	| 'agent'
	| 'notify'
	| 'other';

/**
 * The web-access line for a package that has a page or a process of its own —
 * the only packages whose code can reach the web at all. It can contact any
 * website (Ikenga doesn't limit that), so this is said whether or not the
 * package declares any site: the package that declares NOTHING is where a
 * person would most wrongly assume it reaches nothing. When it declares sites
 * they are named ("It says it uses: …"); otherwise it says it names none.
 * Returns `null` for a package with neither a page nor a process — it has
 * nothing that could reach the web, so no line is shown.
 */
export function webAccessNote(hasPageOrProcess: boolean, declaresNet: boolean): string | null {
	if (!hasPageOrProcess) return null;
	const base = "It can contact any website. Ikenga doesn't limit that.";
	// When it declares sites, the `net` lines beside this note already name them
	// ("Says it uses a website: …"); when it declares none, say so here so the
	// package that names nothing is not mistaken for one that reaches nothing.
	return declaresNet ? base : `${base} It doesn't say which it uses.`;
}

export interface PermissionLine {
	id: string;
	kind: PermissionKind;
	/** "Run a program, with access to your files". */
	says: string;
	/** Exactly what: `git`, `~/Downloads`, `api.github.com`, `GITHUB_TOKEN`. */
	exact: string;
}

const ANY_SITE = /^(?:[a-z]+:\/\/)?\*(?::\*)?(?:\/\*{0,2})?$/i;

/** `https://api.github.com/**` → `api.github.com`; ports and paths that
 *  narrow it stay. */
export function siteOf(raw: string): string {
	return raw.replace(/^[a-z]+:\/\//i, '').replace(/\/(?:\*{1,2})?$/, '');
}

/** Nothing holds a package's programs to the files it names: they open what the person
 *  can. It is said where the program is, and the files are what it says it uses. */
export function programLine(exact: string): PermissionLine {
	return { id: `shell:${exact}`, kind: 'shell', says: 'Run a program, with access to your files', exact };
}
export function writeLine(exact: string): PermissionLine {
	return { id: `write:${exact}`, kind: 'write', says: 'Says it writes files outside its own folder', exact };
}
export function siteLine(raw: string): PermissionLine {
	// Ikenga does not limit which websites a package's page can contact, so a
	// declared site is a DISCLOSURE ("what it says it uses"), not a limit. (The
	// one place `net` is enforced is the mediated backend fetch, host.fetch, for
	// trusted packages — see the install sheet's note.)
	const any = ANY_SITE.test(raw.trim());
	return {
		id: `net:${raw}`,
		kind: 'net',
		says: any ? 'Says it uses websites' : 'Says it uses a website',
		exact: any ? 'any' : siteOf(raw),
	};
}
export function keyLine(exact: string): PermissionLine {
	return { id: `key:${exact}`, kind: 'key', says: 'Read a saved key, by name', exact };
}

/** The four kinds the app asks approval for. */
export function permissionLines(p: NgwaPermsSummary | null | undefined): PermissionLine[] {
	if (!p) return [];
	return [
		...p.shell_execute.map(programLine),
		...p.fs_write_outside_sandbox.map(writeLine),
		...p.net.map(siteLine),
		...p.vault_keys.map(keyLine),
	];
}

/** Its own data folder, and nothing that climbs out of it with `..`. */
const inOwnFolder = (path: string) =>
	/^\$pkg_data(?:[\\/]|$)/.test(path) && !path.split(/[\\/]/).includes('..');

/** Whether everything a manifest declares can be put on the list. One entry
 *  of another shape would be left out of it, and nobody can agree to what
 *  they can't see. */
export function canListAll(permissions: unknown): boolean {
	if (permissions === undefined) return true;
	if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return false;
	return Object.values(permissions).every(
		(v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== '')
	);
}

/** Every permission a package's own description declares, not only the four
 *  that need approval: all of it is shown before an install. */
export function manifestLines(permissions: unknown): PermissionLine[] {
	if (!permissions || typeof permissions !== 'object') return [];
	const out: PermissionLine[] = [];
	const add = (key: string, make: (v: string) => PermissionLine) => {
		const v = (permissions as Record<string, unknown>)[key];
		if (!Array.isArray(v)) return;
		for (const x of v) if (typeof x === 'string' && x) out.push(make(x));
	};
	const line =
		(kind: PermissionKind, says: string) =>
		(exact: string): PermissionLine => ({ id: `${kind}:${says}:${exact}`, kind, says, exact });
	add('shell.execute', programLine);
	add('fs.write', (p) =>
		inOwnFolder(p) ? line('files', 'Says it writes files in its own folder')(p) : writeLine(p)
	);
	add('net', siteLine);
	add('vault.keys', keyLine);
	add('fs.read', (p) =>
		line(
			'files',
			inOwnFolder(p)
				? 'Says it reads files in its own folder'
				: 'Says it reads files outside its own folder'
		)(p)
	);
	add('sqlite.tables', (t) =>
		line(
			'data',
			isKeptTable(t)
				? 'Asks for a table Ikenga keeps to itself. It won’t get it'
				: 'Use a table in Ikenga’s database'
		)(t)
	);
	add('supabase.tables', line('data', 'Use a table in your Supabase project'));
	add('engine', line('agent', 'Send work to your agents'));
	add('notify', line('notify', 'Show you notifications'));
	add('events', line('other', 'Follow or send events inside Ikenga'));
	const known = new Set([
		'shell.execute',
		'fs.write',
		'net',
		'vault.keys',
		'fs.read',
		'sqlite.tables',
		'supabase.tables',
		'engine',
		'notify',
		'events',
	]);
	// A kind this version has no words for is still shown, by its own name.
	for (const key of Object.keys(permissions)) {
		if (!known.has(key)) add(key, line('other', `Something else: ${key}`));
	}
	return out;
}

// `net` is deliberately NOT here: a package's page can contact any website
// whether or not it declares one, so "it does not ask to reach websites" would
// be untrue. Nor is writing files: its programs can, whatever it declares. Only the
// kinds Ikenga actually gates belong in this list.
const NOT_ASKED: ReadonlyArray<[PermissionKind, string]> = [
	['shell', 'run programs'],
	['key', 'read your saved keys'],
];

/** "It does not ask to run programs or to read your saved keys." Names a kind
 *  only when none of it is declared; `null` when every kind is. Never call it
 *  for permissions that couldn't be read. */
export function notAskedFor(lines: readonly PermissionLine[]): string | null {
	const has = new Set(lines.map((l) => l.kind));
	const no = NOT_ASKED.filter(([k]) => !has.has(k)).map(([, w]) => `to ${w}`);
	if (no.length === 0) return null;
	const last = no.pop();
	return `It does not ask ${no.length ? `${no.join(', ')} or ` : ''}${last}.`;
}

/** One line of a stored permission request, as the app spells it elsewhere:
 *  `shell:exec · git`, `fs:write · ~/x`, `net · a.com`, `vault · KEY`, and the
 *  manifest's own `shell.execute`, `fs.write`, `vault.keys`. */
export function lineFromText(text: string): PermissionLine {
	const m = /^\s*([a-z._:]+)\s*(?:·|:|=|\s)\s*(.+)$/i.exec(text);
	const name = (m?.[1] ?? '').toLowerCase().replace(/[:=]$/, '');
	const value = m?.[2]?.trim() ?? '';
	if (value) {
		if (/^(shell([.:_]exec(ute)?)?|spawn)$/.test(name)) return programLine(value);
		if (/^fs[.:_]?write/.test(name)) return writeLine(value);
		if (/^(net|http)$/.test(name)) return siteLine(value);
		if (/^vault([._]keys?)?$/.test(name)) return keyLine(value);
	}
	return { id: `other:${text}`, kind: 'other', says: text, exact: '' };
}

/** What a stopped action was trying to do. */
export function attemptWords(scopeKind: string): string {
	switch (scopeKind) {
		case 'http':
		case 'net':
			return 'reach a website';
		case 'shell.execute':
			return 'run a program';
		case 'fs.write':
			return 'write a file';
		case 'fs.read':
			return 'read a file';
		case 'vault.keys':
		case 'vault':
			return 'read a saved key';
		case 'invoke':
			return 'use a part of Ikenga';
		default:
			return `use ${scopeKind}`;
	}
}

const parse = (raw: string): Record<string, unknown> => {
	try {
		const v: unknown = JSON.parse(raw);
		return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
	} catch {
		return {};
	}
};

/** What the new version asks for that was not allowed before. `other` is true
 *  when something changed that isn't one of its permissions, so it can be said
 *  rather than passed over. */
export function newlyAsked(
	oldCapabilities: string,
	newCapabilities: string
): { lines: PermissionLine[]; other: boolean; fewer: boolean } {
	const was = parse(oldCapabilities);
	const now = parse(newCapabilities);
	const before = manifestLines(was.permissions);
	const after = manifestLines(now.permissions);
	const had = new Set(before.map((l) => l.id));
	const has = new Set(after.map((l) => l.id));
	return {
		lines: after.filter((l) => !had.has(l.id)),
		// Unreadable, or holding something the list would leave out.
		other:
			Object.keys(now).length === 0 ||
			!canListAll(now.permissions) ||
			JSON.stringify(was.capabilities ?? null) !== JSON.stringify(now.capabilities ?? null),
		fewer: before.some((l) => !has.has(l.id)),
	};
}
