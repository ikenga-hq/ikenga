// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const person = vi.hoisted(() => ({ is: true }));
vi.mock('@/lib/by-a-person', () => ({ byAPerson: () => person.is }));

import { askClose, type CloseAnswer, type CloseAsk, useCloseAsk } from '@/lib/panes/ask-close';
import { useTerminalStore } from '@/terminal/session-store';
import { ClosingDialog } from './closing-dialog';

const none: CloseAsk = { tabs: 1, unsaved: [], running: [], problems: [] };
function ask(part: Partial<CloseAsk>) {
	const got = vi.fn<(a: CloseAnswer | null) => void>();
	void askClose({ ...none, ...part }).then(got);
	return got;
}
const press = async (name: string) => {
	fireEvent.click(screen.getByRole('button', { name }));
	await Promise.resolve();
};
const terminal = (id: string, title: string) => ({
	id,
	title,
	spec: { cwd: '/w/web', cmd: ['bash'] },
	ptyId: null,
	status: 'running' as const,
	exitCode: null,
	createdAt: 1,
	owner: { kind: 'sidepane' as const },
});

beforeEach(() => {
	person.is = true;
	useTerminalStore.setState({ tabs: [terminal('t1', 'claude'), terminal('t2', 'dev')] });
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ClosingDialog />
		</QueryClientProvider>
	);
});
afterEach(cleanup);

describe('the question before closing', () => {
	it('offers to keep a running one first, and starts there', async () => {
		const got = ask({ running: ['t1'] });
		const box = await screen.findByRole('dialog', { name: 'claude · web is still running' });
		expect(within(box).getByRole('button', { name: 'Keep it running' })).toBe(
			document.activeElement
		);
		await press('Keep it running');
		expect(got).toHaveBeenCalledWith({ unsaved: 'save', running: 'keep' });
	});

	it('ends it only for a person', async () => {
		const got = ask({ running: ['t1'] });
		await screen.findByRole('dialog');
		person.is = false;
		await press('End it');
		expect(got).not.toHaveBeenCalled();
		expect(screen.getByRole('dialog')).toBeTruthy();
		person.is = true;
		await press('End it');
		expect(got).toHaveBeenCalledWith({ unsaved: 'save', running: 'end' });
	});

	it('asks about one file by name; a script can’t discard it', async () => {
		const got = ask({ unsaved: ['round.ts'] });
		await screen.findByRole('dialog', { name: 'Save round.ts before closing?' });
		person.is = false;
		await press('Discard');
		expect(got).not.toHaveBeenCalled();
		await press('Keep editing');
		expect(got).toHaveBeenCalledWith(null);
	});

	it('lists both kinds in one, and answers for both', async () => {
		const got = ask({ tabs: 4, unsaved: ['a.md', 'b.md'], running: ['t1', 't2'] });
		const box = await screen.findByRole('dialog', { name: 'Close 4 tabs?' });
		expect(within(box).getByText('Still running, 2')).toBeTruthy();
		expect(within(box).getByText('Not saved, 2')).toBeTruthy();
		for (const name of ['claude · web', 'dev · web', 'a.md', 'b.md']) {
			expect(within(box).getByText(name)).toBeTruthy();
		}
		expect((screen.getByLabelText('Keep them running') as HTMLInputElement).checked).toBe(true);
		expect((screen.getByLabelText('Save') as HTMLInputElement).checked).toBe(true);
		fireEvent.click(screen.getByLabelText('End them'));
		person.is = false;
		await press('Close 4 tabs');
		expect(got).not.toHaveBeenCalled();
		person.is = true;
		await press('Close 4 tabs');
		expect(got).toHaveBeenCalledWith({ unsaved: 'save', running: 'end' });
	});

	it('says what couldn’t be saved', async () => {
		ask({ unsaved: ['a.md'], problems: [{ name: 'a.md', why: 'The disk is full.' }] });
		expect((await screen.findByRole('alert')).textContent).toMatch(/Nothing was closed.*a\.md: The disk is full\./);
	});

	it('Escape is Cancel, and a second question while one is up is "no"', async () => {
		const got = ask({ running: ['t1'] });
		const box = await screen.findByRole('dialog');
		await expect(askClose(none)).resolves.toBeNull();
		fireEvent.keyDown(box, { key: 'Escape' });
		await Promise.resolve();
		expect(got).toHaveBeenCalledWith(null);
	});
});

it('is "no" when it can’t be shown', async () => {
	cleanup();
	expect(useCloseAsk.getState().hosts).toBe(0);
	await expect(askClose(none)).resolves.toBeNull();
});
