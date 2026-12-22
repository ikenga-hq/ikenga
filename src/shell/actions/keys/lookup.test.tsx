// The Keys search box: typing finds by name, pressing a key finds what uses it
// (and doesn't run it); conflicts sit on top and lead to the right key.

import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async (orig) => ({
	...(await orig<typeof import('@tanstack/react-router')>()),
	useSearch: () => ({}),
}));
vi.mock('@/shell/ngwa/ngwa-trust-sheet', () => ({ NgwaTrustSheet: () => null }));
vi.mock('@/lib/platform', async (orig) => ({
	...(await orig<typeof import('@/lib/platform')>()),
	isMac: false,
}));

import { buildEffectiveModel } from '@/lib/actions/merge';
import type { ActionsScope, KeybindingRule, UserAction } from '@/lib/actions/types';
import { KeysSurface, lookedUpKey } from './index';

const file = (kind: 'actions' | 'keybindings', scope: ActionsScope, document: unknown) => ({
	kind,
	scope,
	path: `/${scope}/${kind}.json`,
	present: document !== null,
	document,
	stale: false,
	validation: { errors: [], warnings: [] },
	error: null,
});
const action = (id: string, name: string, scope: ActionsScope): UserAction => ({
	id,
	name,
	scope,
	run: { kind: 'open', url: '/x' },
});
const scopeFiles = (scope: ActionsScope, actions: UserAction[], bindings: KeybindingRule[]) => ({
	scope,
	actions: file('actions', scope, { version: 1, actions }),
	keybindings: file('keybindings', scope, { version: 1, bindings }),
});

const model = buildEffectiveModel({
	files: {
		personal: scopeFiles(
			'personal',
			[action('resume', 'Resume last session', 'personal')],
			[{ key: 'mod+shift+u', command: 'resume' }]
		),
		project: scopeFiles(
			'project',
			[action('checks', 'Run release checks', 'project')],
			[{ key: 'mod+shift+u', command: 'checks' }]
		),
		projectId: 'p1',
		projectRoot: '/work/royalti-co',
		projectKeybindingsTrust: { hash: 'h', ruleCount: 1, state: 'trusted' },
		trustError: null,
	},
	packages: [],
	// biome-ignore lint/suspicious/noExplicitAny: a partial fixture of the merge input
} as any);

function mount(onScopeChange = vi.fn()) {
	render(
		<KeysSurface
			scope="personal"
			model={model}
			onScopeChange={onScopeChange}
			onNavigate={() => {}}
		/>
	);
	return { onScopeChange, box: screen.getByLabelText<HTMLInputElement>('Find by name or key') };
}
const names = () => [...document.querySelectorAll('.cmdlbl')].map((e) => e.textContent);

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('the search box', () => {
	it('finds by name as you type', async () => {
		const { box } = mount();
		await userEvent.type(box, 'release');
		expect(names()).toEqual(['Run release checks']);
	});

	it('finds what uses a key you press, and keeps the key from running', () => {
		const { box } = mount();
		const event = createEvent.keyDown(box, { key: 'U', code: 'KeyU', ctrlKey: true, shiftKey: true });
		const reachedWindow = vi.fn();
		window.addEventListener('keydown', reachedWindow);
		fireEvent(box, event);
		window.removeEventListener('keydown', reachedWindow);
		expect(event.defaultPrevented).toBe(true);
		expect(reachedWindow).not.toHaveBeenCalled();
		expect(names()).toContain('Run release checks');
		expect(names()).toContain('Resume last session');
		// Backspace goes back to every key.
		fireEvent.keyDown(box, { key: 'Backspace' });
		expect(names().length).toBeGreaterThan(5);
	});

	it('says so when nothing uses the key', () => {
		const { box } = mount();
		fireEvent.keyDown(box, { key: 'F9', code: 'F9' });
		expect(document.querySelector('.empty')?.textContent).toBe('Nothing uses F9.');
	});

	it('leaves typing, AltGr characters and text editing alone', () => {
		const press = (over: Record<string, unknown>, hasText = false, mac = false) => {
			const init = { key: 'q', code: 'KeyQ', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...over };
			const nativeEvent = new KeyboardEvent('keydown', init as KeyboardEventInit);
			// biome-ignore lint/suspicious/noExplicitAny: only the fields it reads
			return lookedUpKey({ ...init, nativeEvent } as any, hasText, mac);
		};
		expect(press({})).toBeNull();
		expect(press({ key: 'Tab', code: 'Tab' })).toBeNull();
		expect(press({ key: '@', ctrlKey: true, altKey: true })).toBeNull();
		expect(press({ key: 'v', code: 'KeyV', ctrlKey: true }, true)).toBeNull();
		expect(press({ key: 'v', code: 'KeyV', ctrlKey: true }, false)).toBe('mod+v');
		expect(press({ key: 'k', code: 'KeyK', metaKey: true }, false, true)).toBe('mod+k');
	});
});

describe('conflicts', () => {
	it('come first, and say which action wins and where', async () => {
		const { onScopeChange } = mount();
		const card = screen.getByRole('list', { name: 'Conflicts' });
		expect(card.textContent).toContain(
			'“Run release checks” from royalti-co wins while that project is open.'
		);
		expect(
			card.compareDocumentPosition(document.querySelector('table.keys')!) &
				Node.DOCUMENT_POSITION_FOLLOWING
		).toBeTruthy();
		// The project's key is changed in the project's file.
		await userEvent.click(
			screen.getByRole('button', { name: 'Change the key for “Run release checks”' })
		);
		expect(onScopeChange).toHaveBeenCalledWith('project');
		await waitFor(() =>
			expect(document.querySelector('[data-active-recorder] .rec')?.textContent).toBe('Press a key…')
		);
	});

	it('can be left as they are, and stay left', async () => {
		mount();
		await userEvent.click(screen.getByRole('button', { name: 'Leave it' }));
		expect(screen.queryByRole('list', { name: 'Conflicts' })).toBeNull();
		cleanup();
		mount();
		expect(screen.queryByRole('list', { name: 'Conflicts' })).toBeNull();
		// Still counted, and still listed when asked for.
		await userEvent.click(screen.getByRole('button', { name: 'Conflicts 1' }));
		expect(names().sort()).toEqual(['Resume last session', 'Run release checks']);
	});
});
