import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ write: vi.fn(), enabled: vi.fn(), refresh: vi.fn(), on: false }));
vi.mock('@/lib/settings/client', () => ({ writeSettingsField: m.write }));
vi.mock('@/shell/conversations/store', () => ({
	CONVERSATIONS_FIELD: 'workspace.conversations',
	setConversationsEnabled: m.enabled,
}));
vi.mock('@/shell/settings/field', () => ({
	SettingsFieldRow: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	useSettingsSection: () => ({
		result: { effective: { workspace: { conversations: m.on } } },
		refresh: m.refresh,
	}),
}));

import { ConversationsSwitch } from './conversations-switch';

beforeEach(() => {
	m.write.mockReset().mockResolvedValue(undefined);
	m.enabled.mockReset();
	m.on = false;
});
afterEach(cleanup);

it('saves the switch for you, and the rest of Ikenga follows at once', async () => {
	render(<ConversationsSwitch />);
	const toggle = screen.getByRole('switch', { name: 'Talk to Claude in a conversation' });
	expect(toggle.getAttribute('aria-checked')).toBe('false');
	fireEvent.click(toggle);
	await waitFor(() => expect(m.enabled).toHaveBeenCalledWith(true));
	expect(m.write).toHaveBeenCalledWith({
		scope: 'personal',
		field: 'workspace.conversations',
		value: true,
	});
});

it('a change that didn’t save says so, and turns nothing on', async () => {
	m.write.mockRejectedValue(new Error('read-only'));
	render(<ConversationsSwitch />);
	fireEvent.click(screen.getByRole('switch'));
	expect((await screen.findByRole('alert')).textContent).toContain('read-only');
	expect(m.enabled).not.toHaveBeenCalled();
});
