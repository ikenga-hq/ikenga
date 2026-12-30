// What an ending took off the server, in words: how many keys, and which AI
// apps somebody was signed in to. For the People page and the audit log.

export interface RemovedKeys {
	/** Saved by them in Ikenga. */
	savedKeys: number;
	/** Given to their account by whoever runs the server. */
	givenKeys: number;
	signIns: readonly string[];
}

const listed = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/** "3 keys and the sign-ins to Claude and Codex", or `null` for nothing. */
export function removedWords({ savedKeys, givenKeys, signIns }: RemovedKeys): string | null {
	const keys = savedKeys + givenKeys;
	const parts = [
		...(keys > 0 ? [`${keys} ${keys === 1 ? 'key' : 'keys'}`] : []),
		...(signIns.length > 0
			? [`the sign-in${signIns.length === 1 ? '' : 's'} to ${listed.format(signIns)}`]
			: []),
	];
	return parts.length > 0 ? parts.join(' and ') : null;
}
