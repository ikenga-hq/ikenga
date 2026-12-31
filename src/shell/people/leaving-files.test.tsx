// What somebody who left still has on the server: how much, how long it is
// kept, and that only the owner's own "yes" to a dialog deletes it.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	accessPeopleLeaving: vi.fn(),
	accessPeopleHandover: vi.fn(),
	accessPeopleFiles: vi.fn(),
	accessPeopleFilesKeep: vi.fn(),
	accessPeopleFilesDelete: vi.fn(),
}));

vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	...mocks,
}));
vi.mock('@tanstack/react-router', async () => (await import('./test-router')).linkOnly);

import type { HandoverProject, KeptFiles } from '@/lib/access/client';

import { filesLeft, keepOptions } from './leaving-files';
import { LeavingPage } from './leaving-page';
import { day } from './when';

const DAY = 86_400_000;
const NOW = Date.now();
const files = (over: Partial<KeptFiles> = {}): KeptFiles => ({
	endedAt: NOW,
	askAt: NOW + 30 * DAY,
	due: false,
	deleteFrom: NOW + 30 * DAY,
	keptBy: null,
	there: {
		projects: { files: 1200, bytes: 46 * 1024 * 1024 },
		outside: { files: 1, bytes: 1024 },
		records: { files: 0, bytes: 0 },
		elsewhere: 0,
	},
	trouble: null,
	deletingAt: null,
	deletedBy: null,
	deletedAt: null,
	gone: null,
	problem: null,
	...over,
});
const OVER = { endedAt: NOW - 31 * DAY, askAt: NOW - DAY, due: true, deleteFrom: NOW - DAY };
const GIVEN_UP = {
	...OVER,
	due: false,
	there: null,
	deletingAt: NOW,
	deletedBy: 'ned',
	gone: { files: 1201, bytes: 46 * 1024 * 1024 },
};
const project = (state: HandoverProject['state']) => ({
	projects: [
		{
			projectId: 'site',
			name: 'Client website',
			state,
			to: null,
			toProject: null,
			offeredAt: null,
			doneAt: null,
			declinedBy: null,
			problem: null,
			copied: null,
			total: null,
			goingOn: null,
			readOnly: null,
			people: [],
		},
	],
	known: true,
	candidates: [],
});

beforeEach(() => {
	mocks.accessPeopleLeaving.mockResolvedValue({
		person: {
			principalId: 'p-tobi',
			username: 'tobi',
			isAdmin: false,
			isYou: false,
			state: 'ended',
			endedAt: NOW,
			endedBy: 'ned',
			workStopped: true,
			keysRemoved: true,
			removed: { savedKeys: 0, givenKeys: 0, signIns: [] },
			agentsOff: true,
			agents: 0,
			leaving: { total: 1, left: 0 },
			filesDeleted: false,
			devices: 0,
			pendingInvites: 0,
			outsideLinks: 0,
			pausedLinks: 0,
			sharedProjects: [],
		},
		list: { items: [], keysKnown: true },
	});
	mocks.accessPeopleHandover.mockResolvedValue(project('kept'));
	mocks.accessPeopleFiles.mockResolvedValue(files());
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.clearAllMocks();
});

const page = () => render(<LeavingPage principalId="p-tobi" me="p-ned" />);
const card = async (state: string) => {
	await waitFor(() =>
		expect(document.querySelector(`[data-leaving-files="${state}"]`)).not.toBeNull()
	);
	return document.querySelector<HTMLElement>(`[data-leaving-files="${state}"]`)!;
};
const button = (name: string) => screen.getByRole('button', { name });
const said = () => screen.getAllByRole('status')[0].textContent;

describe('while they are kept', () => {
	it('says how much there is and until when, and offers no way to delete them', async () => {
		page();
		const row = await card('kept');
		expect(row.textContent).toContain(`Kept until ${day(NOW + 30 * DAY, NOW)}`);
		expect(row.textContent).toContain('It deletes nothing by itself.');
		expect(screen.getByText('1200 files, 46.0 MB')).toBeTruthy();
		expect(screen.getByText('1 file, 1.0 KB')).toBeTruthy();
		expect(screen.getByText('Nothing')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Delete them…' })).toBeNull();
		expect(said()).toContain('Everything on this list is settled.');
		expect(screen.getByText('Nothing of tobi’s was deleted')).toBeTruthy();
	});

	it('counts from the ending in the first 30 days, and from now after them', () => {
		expect(keepOptions(files(), NOW + DAY).map((o) => o.label)).toEqual([
			`Until ${day(NOW + 30 * DAY, NOW + DAY)}`,
			`Until ${day(NOW + 90 * DAY, NOW + DAY)}`,
			'Until you decide',
		]);
		expect(keepOptions(files(OVER), NOW)[0]).toMatchObject({
			label: `Until ${day(NOW + 30 * DAY, NOW)}`,
			sub: '30 more days.',
		});
	});

	it('keeps them as long as is chosen', async () => {
		mocks.accessPeopleFilesKeep.mockResolvedValue(files({ askAt: null, keptBy: 'ned' }));
		page();
		await card('kept');
		fireEvent.click(button('Change…'));
		fireEvent.click(screen.getByRole('radio', { name: /Until you decide/ }));
		fireEvent.click(button('Save'));
		await waitFor(() => expect(screen.getByText('Kept until you decide')).toBeTruthy());
		expect(mocks.accessPeopleFilesKeep).toHaveBeenCalledWith('p-tobi', null);
		expect((await card('kept')).textContent).toContain('ned chose this.');
	});

	it('says so when the choice wasn’t kept', async () => {
		mocks.accessPeopleFilesKeep.mockRejectedValue(new Error('internal: the disk is full'));
		page();
		await card('kept');
		fireEvent.click(button('Change…'));
		fireEvent.click(button('Save'));
		expect((await screen.findByRole('alert')).textContent).toContain('Nothing was changed.');
	});
});

describe('when it is time', () => {
	beforeEach(() => void mocks.accessPeopleFiles.mockResolvedValue(files(OVER)));

	it('is one more thing to do', async () => {
		page();
		await card('due');
		expect(said()).toContain('1 thing is left for you');
		expect(filesLeft(files(OVER))).toBe(true);
		expect(filesLeft(files())).toBe(false);
	});

	it('waits for every project to be decided on', async () => {
		mocks.accessPeopleHandover.mockResolvedValue(project('open'));
		page();
		const row = await card('due');
		await waitFor(() => expect(row.textContent).toContain('decide on each project above: 1 is'));
		expect(button('Delete them…')).toHaveProperty('disabled', true);
	});

	it('names what goes and what stays, and deletes nothing when it is closed', async () => {
		page();
		await card('due');
		await waitFor(() => expect(button('Delete them…')).toHaveProperty('disabled', false));
		fireEvent.click(button('Delete them…'));
		const dialog = await screen.findByRole('dialog');
		expect(dialog.textContent).toContain('This can’t be undone');
		expect(dialog.textContent).toContain('1201 files');
		expect(dialog.textContent).toContain('The new owner’s copy isn’t touched.');
		expect(dialog.textContent).toContain('Backups made before today still hold copies');
		expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Keep them' }));
		fireEvent.click(button('Keep them'));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(mocks.accessPeopleFilesDelete).not.toHaveBeenCalled();
	});

	it('leaves every step to a person', async () => {
		page();
		await card('due');
		await waitFor(() => expect(button('Delete them…')).toHaveProperty('disabled', false));
		for (const name of ['Delete them…', 'Keep them longer…'])
			expect(button(name).hasAttribute('data-person-only')).toBe(true);
		fireEvent.click(button('Delete them…'));
		expect((await screen.findByText('Delete for good')).hasAttribute('data-person-only')).toBe(
			true
		);
	});

	it('follows them until they are gone', async () => {
		mocks.accessPeopleFilesDelete.mockResolvedValue(files(GIVEN_UP));
		page();
		await card('due');
		await waitFor(() => expect(button('Delete them…')).toHaveProperty('disabled', false));
		vi.useFakeTimers({ shouldAdvanceTime: true });
		fireEvent.click(button('Delete them…'));
		mocks.accessPeopleFiles.mockResolvedValue(files({ ...GIVEN_UP, deletedAt: NOW }));
		fireEvent.click(button('Delete for good'));
		await card('deleting');
		await act(() => vi.advanceTimersByTimeAsync(1_600));
		const row = await card('deleted');
		expect(row.textContent).toContain('1201 files, 46.0 MB. ned chose this');
		expect(screen.queryByText('Nothing of tobi’s was deleted')).toBeNull();
		expect(
			screen.getByText('Had no new owner, and was deleted with their other files.')
		).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Client website: undo' })).toBeNull();
		expect(screen.getByText('What Ikenga can’t delete')).toBeTruthy();
	});

	it('can’t offer it for files that aren’t Ikenga’s to delete', async () => {
		mocks.accessPeopleFiles.mockResolvedValue(
			files({ ...OVER, trouble: 'some of it is on another disk' })
		);
		page();
		expect((await card('due')).textContent).toContain(
			'They can’t be deleted from here: some of it is on another disk.'
		);
		expect(screen.queryByRole('button', { name: 'Delete them…' })).toBeNull();
	});
});

it('says what stopped it, and tries again', async () => {
	mocks.accessPeopleFiles.mockResolvedValue(
		files({ ...GIVEN_UP, problem: 'something of theirs still runs' })
	);
	mocks.accessPeopleFilesDelete.mockResolvedValue(files({ ...GIVEN_UP, deletedAt: NOW }));
	page();
	expect((await card('stuck')).textContent).toContain('Something of theirs still runs.');
	expect(said()).toContain('1 thing is left for you');
	mocks.accessPeopleFiles.mockResolvedValue(files({ ...GIVEN_UP, deletedAt: NOW }));
	fireEvent.click(button('Try again'));
	await card('deleted');
	expect(mocks.accessPeopleFilesDelete).toHaveBeenCalledWith('p-tobi');
});
