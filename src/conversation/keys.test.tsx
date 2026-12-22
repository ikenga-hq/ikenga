import { cleanup, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hasCommandHandler, runCommand } from '@/lib/keymap/commands';
import { computeContextKeys, focusMarkerProps } from '@/lib/keymap/context-keys';

import { useConversationKeys } from './keys';

function View({ name, stop }: { name: string; stop: () => void }) {
	const root = useRef<HTMLDivElement>(null);
	const nothing = () => {};
	useConversationKeys(root, {
		'conversation.stop': stop,
		'conversation.go-to-request': nothing,
		'conversation.previous-turn': nothing,
		'conversation.next-turn': nothing,
	});
	return (
		<div ref={root} {...focusMarkerProps('conversation')}>
			<textarea aria-label={name} />
		</div>
	);
}

afterEach(cleanup);

describe('conversation keys', () => {
	it('go to the conversation that has focus, and end with the last one', () => {
		const a = vi.fn();
		const b = vi.fn();
		const { unmount } = render(
			<>
				<View name="a" stop={a} />
				<View name="b" stop={b} />
			</>
		);
		screen.getByLabelText('a').focus();
		runCommand({ command: 'conversation.stop', source: 'key' });
		expect(a).toHaveBeenCalledTimes(1);
		expect(b).not.toHaveBeenCalled();
		unmount();
		expect(hasCommandHandler('conversation.stop')).toBe(false);
	});

	it('hold while typing in the composer', () => {
		render(<View name="a" stop={() => {}} />);
		const keys = computeContextKeys({
			activeElement: screen.getByLabelText('a'),
			pane: null,
			filesSelectedPath: null,
			project: null,
			paletteOpen: false,
		});
		expect(keys).toMatchObject({ conversationFocus: true, inputFocus: true });
	});
});
