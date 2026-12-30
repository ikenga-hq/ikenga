// Why git can't be read, told apart from what the host says. The sentences are in
// `git-refusals.json`, which a test in `git.rs` holds against its own.

import sentences from './git-refusals.json';

type Refusal = keyof typeof sentences;

/** What a person is told of a repository Ikenga doesn't read, whatever they try. */
const WORDS: Record<Refusal, string> = {
	network: 'Ikenga can’t read git in a network folder or in WSL yet.',
	noGit: 'Git isn’t installed on this computer.',
	alternates: 'Part of its history is kept in another repository, which Ikenga doesn’t read.',
	refStorage: 'It keeps its branches in a way Ikenga can’t read yet.',
	gitIsALink: 'Its .git folder is a link to another place, which Ikenga doesn’t follow.',
	linkInside:
		'Something in its .git folder is a link to another place, which Ikenga doesn’t follow.',
	outside: 'Its git folder is outside the folders Ikenga may open here.',
};

export type GitTrouble =
	/** Nothing to tell: the files are refused as well, and that is said where they
	 *  would be. */
	| { kind: 'quiet' }
	/** By design: trying again changes nothing. */
	| { kind: 'never'; why: string }
	| { kind: 'failed' };

export function gitTrouble(said: string): GitTrouble {
	const kind = (Object.keys(sentences) as Refusal[]).find((k) => said.includes(sentences[k]));
	if (/path outside allowlist|is not a directory/.test(said)) return { kind: 'quiet' };
	return kind ? { kind: 'never', why: WORDS[kind] } : { kind: 'failed' };
}

/** What its git folder leads to isn't to be looked for by anyone: the git package would. */
export const isNotToBeLookedFor = (said: string) =>
	said.includes(sentences.outside) || said.includes(sentences.linkInside);
