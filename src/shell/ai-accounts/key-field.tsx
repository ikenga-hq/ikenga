// Where a key from the Claude Console is pasted.

import type { RefObject } from 'react';

import { type KeyKind, PastedKey } from '@/components/pasted-key';
import { KEY_REFUSED, readPasted } from '@/lib/ai-accounts';
import { type AiKeyRefusal, aiKeyTest } from '@/lib/tauri-cmd';

import { WrongToken } from './wrong-token';

const CLAUDE: Omit<KeyKind<AiKeyRefusal>, 'more'> = {
	label: 'Key from the Claude Console',
	hint: 'It’s tested as soon as you paste it. That costs nothing.',
	testing: 'Testing it with Anthropic. This costs nothing…',
	read: readPasted,
	test: async (key) => {
		const said = await aiKeyTest(key);
		if (said.ok) return { is: 'works', last4: said.last4 };
		return said.reason === 'unreachable'
			? { is: 'unknown', why: KEY_REFUSED.unreachable }
			: { is: 'wrong', reason: said.reason };
	},
	wrong: (reason) => (reason === 'subscription_token' ? null : KEY_REFUSED[reason]),
};

export function KeyField({
	onSignIn,
	...field
}: {
	held: RefObject<string | null>;
	disabled: boolean;
	/** A tested key is held, or none is any more. */
	onWorks: (works: boolean) => void;
	onSignIn: () => void;
}) {
	return (
		<PastedKey
			{...field}
			kind={{
				...CLAUDE,
				more: (reason) =>
					reason === 'subscription_token' ? <WrongToken onSignIn={onSignIn} /> : null,
			}}
		/>
	);
}
