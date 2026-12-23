// What the other version of a file is called, beside it: `round.mine.ts`.
//
// The name goes in before the last ending, so the copy opens as the same kind
// of file, and `round.test.ts` becomes `round.test.mine.ts`, which no test
// runner looks for. Where everything with an ending is compiled, run or loaded
// whatever it is called, the word goes last instead: `round.go.mine`.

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
	const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
	const [dir, name] = [path.slice(0, at), path.slice(at)];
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

const TRIES = 99;

/** The first of those names that nothing has, by `taken`. */
export async function freeCopyPath(
	path: string,
	tag: string,
	taken: (path: string) => Promise<boolean>
): Promise<string> {
	for (let n = 1; n < TRIES; n++) {
		const p = copyPath(path, tag, n);
		if (!(await taken(p))) return p;
	}
	return copyPath(path, `${tag}-${Date.now()}`);
}
