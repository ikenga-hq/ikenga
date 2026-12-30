// Where a key to share is pasted.

import type { RefObject } from 'react';

import { type KeyKind, PastedKey } from '@/components/pasted-key';
import { type AiService, keyRefused, readPasted } from '@/lib/ai-accounts';
import { type AiKeyRefusal, aiKeyTest } from '@/lib/tauri-cmd';

import { WrongToken } from './wrong-token';

const kindOf = ({ id, name, from }: AiService): Omit<KeyKind<AiKeyRefusal>, 'more'> => ({
	label: `Key from ${from}`,
	hint: 'It’s tested as soon as you paste it. That costs nothing.',
	testing: `Testing it with ${name}. This costs nothing…`,
	read: (text) => readPasted(id, text),
	test: async (key) => {
		const said = await aiKeyTest(id, key);
		if (said.ok) return { is: 'works', last4: said.last4 };
		return said.reason === 'unreachable'
			? { is: 'unknown', why: keyRefused(id, said.reason) }
			: { is: 'wrong', reason: said.reason };
	},
	wrong: (reason) => (reason === 'subscription_token' ? null : keyRefused(id, reason)),
});

export function KeyField({
	service,
	onSignIn,
	...field
}: {
	service: AiService;
	held: RefObject<string | null>;
	disabled: boolean;
	/** A tested key is held, or none is any more. */
	onWorks: (works: boolean) => void;
	/** `null`: its program isn’t here to sign in to. */
	onSignIn: (() => void) | null;
}) {
	return (
		<PastedKey
			{...field}
			kind={{
				...kindOf(service),
				more: (reason) =>
					reason === 'subscription_token' ? (
						<WrongToken service={service} onSignIn={onSignIn} />
					) : null,
			}}
		/>
	);
}
