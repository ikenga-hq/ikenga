// What the other version of a file is called, beside it: `round.mine.ts`.
//
// The name goes in before the last ending, so the copy opens as the same kind
// of file, and `round.test.ts` becomes `round.test.mine.ts`, which no test
// runner looks for. Where everything with an ending is compiled, run or loaded
// whatever it is called, the word goes last instead: `round.go.mine`.

import { splitPath } from '@/lib/paths/spelling';

/** Endings whose files take effect by being in the folder. */
const TAKES_EFFECT = new Set(
	'go java kt cs fs vb swift sql tf tfvars hcl service timer socket conf rules desktop'.split(' ')
);

function takesEffect(path: string, name: string, ending: string): boolean {
	return (
		TAKES_EFFECT.has(ending) ||
		// pytest: `test_*.py`, whatever follows.
		(ending === 'py' && /^(test_|conftest\.)/.test(name)) ||
		/[\\/]\.(github|gitea|forgejo)[\\/]workflows[\\/]/.test(path)
	);
}

/** What to call a version by who made it: "@review" is `review`. */
export function tagOf(name: string | null): string {
	const tag = (name ?? '')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 24);
	return tag && tag !== 'mine' ? tag : 'theirs';
}

/** The `n`th name for that version of `path`. `n` from 1. */
export function copyPath(path: string, tag: string, n = 1): string {
	const { name } = splitPath(path);
	const dir = path.slice(0, -name.length);
	const word = n === 1 ? tag : `${tag}-${n}`;
	const dot = name.lastIndexOf('.');
	// `.env`, `Makefile`: no ending to keep. `.env.local` is one name too.
	if (
		dot <= 0 ||
		name.startsWith('.env') ||
		takesEffect(path, name, name.slice(dot + 1).toLowerCase())
	) {
		return `${dir}${name}.${word}`;
	}
	return `${dir}${name.slice(0, dot)}.${word}${name.slice(dot)}`;
}

/** The names to try for a file Git ignores, `copyPath`'s first: `.env` is often
 *  ignored by that name only, or with what ends in `.local`. None of them is
 *  one a program reads by itself. */
function hiddenNames(path: string, tag: string, n: number): string[] {
	const usual = splitPath(copyPath(path, tag, n)).name;
	const { name } = splitPath(path);
	const word = n === 1 ? tag : `${tag}-${n}`;
	const dot = name.lastIndexOf('.');
	const names = [usual, `${name}.${word}`];
	if (name.startsWith('.env.')) names.push(`${name.slice(0, dot)}.${word}${name.slice(dot)}`);
	names.push(`${name}.${word}.local`);
	if (name.startsWith('.')) names.push(`${word}${name}`);
	return [...new Set(names)];
}

/** `ignored`: for each name beside the file, whether Git leaves it out. */
export type Ignored = (dir: string, names: string[]) => Promise<(boolean | null)[]>;

/** The file is ignored and its copy isn't, so a commit could take the copy in.
 *  `unknown`: Git couldn't tell. */
export type Exposed = 'no' | 'yes' | 'unknown';

export async function exposedBy(path: string, copy: string, ignored: Ignored): Promise<Exposed> {
	const { dir, name } = splitPath(path);
	try {
		const [file, beside] = await ignored(dir || '/', [name, splitPath(copy).name]);
		return file === true && beside !== true ? 'yes' : 'no';
	} catch {
		return 'unknown';
	}
}

const TRIES = 99;

/** The first name for the copy that nothing has, by `taken`. For a file Git
 *  ignores it is one that is ignored too, where there is one. */
export async function freeCopyPath(
	path: string,
	tag: string,
	taken: (path: string) => Promise<boolean>,
	ignored: Ignored
): Promise<{ path: string; exposed: Exposed }> {
	const { dir, name } = splitPath(path);
	const beside = (n: string) => path.slice(0, -name.length) + n;
	let exposed: Exposed = 'no';
	let hides: ((n: number) => string[]) | null = null;
	const names = hiddenNames(path, tag, 1);
	try {
		const [file, ...copies] = await ignored(dir || '/', [name, ...names]);
		if (file === true) {
			// The kind of name that is ignored; its number makes no difference to
			// Git, and is looked at again below.
			const kinds = names.flatMap((_, i) => (copies[i] === true ? [i] : []));
			if (kinds.length === 0) exposed = 'yes';
			else {
				hides = (n) => {
					const all = hiddenNames(path, tag, n);
					return kinds.flatMap((i) => all[i] ?? []);
				};
			}
		}
	} catch {
		exposed = 'unknown';
	}
	for (let n = 1; n < TRIES; n++) {
		for (const p of hides ? hides(n).map(beside) : [copyPath(path, tag, n)]) {
			if (await taken(p)) continue;
			return { path: p, exposed: hides && n > 1 ? await exposedBy(path, p, ignored) : exposed };
		}
	}
	const last = copyPath(path, `${tag}-${Date.now()}`);
	return { path: last, exposed: await exposedBy(path, last, ignored) };
}
