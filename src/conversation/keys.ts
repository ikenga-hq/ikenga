// The conversation's keys (docs/chat/design/README.md, "Keyboard"). Bindings
// are in the keymap registry; each open conversation registers what they do.

import { type RefObject, useEffect, useRef } from 'react';

import { type CommandHandler, registerCommands } from '@/lib/keymap/commands';
import { installKeyDispatcher } from '@/lib/keymap/dispatcher';

export interface ConversationKeys {
	/** `Mod+.` */
	'conversation.stop': () => void;
	/** `Alt+A`: to the open approval or question. */
	'conversation.go-to-request': () => void;
	/** `Alt+Up` */
	'conversation.previous-turn': () => void;
	/** `Alt+Down` */
	'conversation.next-turn': () => void;
}

const COMMANDS = [
	'conversation.stop',
	'conversation.go-to-request',
	'conversation.previous-turn',
	'conversation.next-turn',
] as const satisfies readonly (keyof ConversationKeys)[];

const open = new Map<RefObject<HTMLElement | null>, RefObject<ConversationKeys>>();
let unregister: (() => void) | null = null;

/** Several conversations can be on screen, so a key goes to the one that has
 *  focus. */
function run(command: keyof ConversationKeys): CommandHandler {
	return ({ event }) => {
		const at = event?.target instanceof Node ? event.target : document.activeElement;
		for (const [root, keys] of open) {
			if (root.current?.contains(at)) {
				keys.current[command]();
				return;
			}
		}
	};
}

/** Answer the conversation keys while focus is inside `root`. */
export function useConversationKeys(
	root: RefObject<HTMLElement | null>,
	keys: ConversationKeys
): void {
	const latest = useRef(keys);
	latest.current = keys;
	useEffect(() => {
		open.set(root, latest);
		// The phone has no frame that would have done it.
		installKeyDispatcher();
		unregister ??= registerCommands(Object.fromEntries(COMMANDS.map((c) => [c, run(c)])));
		return () => {
			open.delete(root);
			if (open.size > 0) return;
			unregister?.();
			unregister = null;
		};
	}, [root]);
}
