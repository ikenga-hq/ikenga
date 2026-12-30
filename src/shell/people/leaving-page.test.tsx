// The page of somebody who left: what it says was done, what it leaves to the
// owner, and that only an answer the server kept is shown as one.

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	accessStatus: vi.fn(),
	accessPeopleLeaving: vi.fn(),
	accessPeopleLeavingAnswer: vi.fn(),
	accessPeopleLeavingAdd: vi.fn(),
	accessPeopleLeavingRemove: vi.fn(),
	accessPeopleHandover: vi.fn(),
	accessPeopleFiles: vi.fn(),
}));

vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	...mocks,
}));
vi.mock('@tanstack/react-router', async () => (await import('./test-router')).linkOnly);

import type { LeavingItem, LeavingPerson, ServerPerson } from '@/lib/access/client';

import { doneLines } from './leaving-page';
import { MembersTab } from './members';
import { setSearch } from './test-router';

const TOBI = '01890a5d-ac96-774b-bcce-b302099a8001';

const tobi = (over: Partial<ServerPerson> = {}): ServerPerson => ({
	principalId: TOBI,
	username: 'tobi',
	isAdmin: false,
	isYou: false,
	state: 'ended',
	endedAt: Date.now(),
	endedBy: 'ned',
	workStopped: true,
	keysRemoved: true,
	removed: { savedKeys: 2, givenKeys: 1, signIns: ['Claude'] },
	agentsOff: true,
	agents: 1,
	leaving: { total: 5, left: 5 },
	devices: 0,
	pendingInvites: 0,
	outsideLinks: 0,
	pausedLinks: 2,
	filesDeleted: false,
	sharedProjects: [{ projectId: 'a', name: 'site', people: ['nkem'] }],
	...over,
});
const item = (
	kind: LeavingItem['kind'],
	name: string,
	over: Partial<LeavingItem> = {}
): LeavingItem => ({ kind, name, answer: null, answeredAt: null, answeredBy: null, ...over });
const ITEMS = [
	item('everyone', 'OPENAI_API_KEY'),
	item('account', 'GH_TOKEN'),
	item('service', 'github'),
	item('service', 'claude'),
	item('own', 'Figma'),
];
const list = (
	items = ITEMS,
	over: Partial<ServerPerson> = {},
	keysKnown = true
): LeavingPerson => ({
	person: tobi(over),
	list: { items, keysKnown },
});
const answered = (name: string, answer: LeavingItem['answer']) =>
	ITEMS.map((i) =>
		i.name === name ? { ...i, answer, answeredAt: Date.now(), answeredBy: 'ned' } : i
	);

beforeEach(() => {
	setSearch({ leaving: TOBI });
	mocks.accessStatus.mockResolvedValue({
		tier: 't1',
		store: 'ok',
		principal: { principalId: 'ned', username: 'ned', isAdmin: true },
		credential: { via: 'session', deviceId: null, tier: 'full' },
		caps: [],
		adminStrength: true,
		publicUrl: null,
		sharingEnabled: true,
		share: null,
	});
	mocks.accessPeopleLeaving.mockResolvedValue(list());
	mocks.accessPeopleHandover.mockResolvedValue({ projects: [], known: true, candidates: [] });
	mocks.accessPeopleFiles.mockResolvedValue({
		endedAt: 1,
		askAt: null,
		due: false,
		deleteFrom: 1,
		keptBy: null,
		there: null,
		trouble: null,
		deletingAt: null,
		deletedBy: null,
		deletedAt: null,
		gone: null,
		problem: null,
	});
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	setSearch({});
});

const row = async (name: string) =>
	within(
		(await screen.findByText(name, { selector: '[data-leaving-item] *' })).closest<HTMLElement>(
			'[data-leaving-item]'
		)!
	);
/** The line under the name. A list that is still being read has one too. */
const said = () => screen.getAllByRole('status')[0];
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));

describe('what was done', () => {
	it('lists what the ending did', () => {
		expect(doneLines(tobi())).toEqual([
			'tobi is signed out everywhere, and their password no longer works.',
			'Everything running for them has stopped.',
			'Removed 3 keys and the sign-in to Claude from this server. Nobody inherits them.',
			'Switched off 1 scheduled agent. They stay off.',
			'Paused 2 outside links. Nobody can open a file with one.',
			'nkem can still read site, which tobi shares. Nobody can change anything there.',
		]);
	});

	it('leaves out what wasn’t seen to happen, and says so', async () => {
		const half = { workStopped: false, keysRemoved: false, agentsOff: false };
		expect(doneLines(tobi({ ...half, pausedLinks: 0, sharedProjects: [] }))).toHaveLength(1);
		mocks.accessPeopleLeaving.mockResolvedValue(list(ITEMS, half));
		render(<MembersTab />);
		expect(await screen.findByText('Ending tobi’s access isn’t finished')).toBeTruthy();
		expect(screen.queryByText('Everything running for them has stopped.')).toBeNull();
		expect(screen.queryByText(/It’s off this server/)).toBeNull();
	});
});

describe('what is left', () => {
	it('names each key and place, and what to do about it', async () => {
		render(<MembersTab />);
		expect(await screen.findByRole('heading', { name: 'tobi is leaving' })).toBeTruthy();
		expect(said().textContent).toContain('5 things are left for you');
		expect((await row('OPENAI_API_KEY')).getByText(/^Set for everyone here/)).toBeTruthy();
		expect((await row('GH_TOKEN')).getByText(/^Was set for tobi’s account. It’s off/)).toBeTruthy();
		expect((await row('GitHub')).getByText(/from your organization/)).toBeTruthy();
		expect(screen.getByText(/can’t find keys written inside files or projects/)).toBeTruthy();
		expect(await screen.findByText('tobi had no projects.')).toBeTruthy();
	});

	it('shows an answer only once the server has kept it, and takes it back', async () => {
		render(<MembersTab />);
		let keep: (p: LeavingPerson) => void = () => {};
		mocks.accessPeopleLeavingAnswer.mockReturnValue(
			new Promise<LeavingPerson>((r) => {
				keep = r;
			})
		);
		await press('OPENAI_API_KEY: replaced');
		expect(mocks.accessPeopleLeavingAnswer).toHaveBeenCalledWith(
			TOBI,
			'everyone',
			'OPENAI_API_KEY',
			'done'
		);
		expect((await row('OPENAI_API_KEY')).queryByText(/^Replaced, says/)).toBeNull();
		keep(list(answered('OPENAI_API_KEY', 'done')));
		expect(await screen.findByText(/^Replaced, says ned/)).toBeTruthy();
		expect(said().textContent).toContain('4 things are left for you');

		mocks.accessPeopleLeavingAnswer.mockResolvedValue(list());
		await press('OPENAI_API_KEY: undo');
		await screen.findByRole('button', { name: 'OPENAI_API_KEY: replaced' });
		expect(mocks.accessPeopleLeavingAnswer).toHaveBeenLastCalledWith(
			TOBI,
			'everyone',
			'OPENAI_API_KEY',
			null
		);
	});

	it('names a file that went to a new owner, and what to do about it', async () => {
		mocks.accessPeopleLeaving.mockResolvedValue(
			list([
				item('file', 'site/.env'),
				item('file', 'site/key.pem', { answer: 'not_needed', answeredBy: 'ned' }),
			])
		);
		render(<MembersTab />);
		expect((await row('site/.env')).getByText(/^May hold a key that tobi knew/)).toBeTruthy();
		expect((await row('site/.env')).getByText('No key in it')).toBeTruthy();
		expect((await row('site/key.pem')).getByText('No key in it, says ned.')).toBeTruthy();
	});

	it('says when an answer wasn’t kept, on the thing itself', async () => {
		render(<MembersTab />);
		mocks.accessPeopleLeavingAnswer.mockRejectedValue(new Error('forbidden: not yours'));
		await press('GitHub: wasn’t there');
		const alert = await (await row('GitHub')).findByRole('alert');
		expect(alert.textContent).toMatch(/Nothing was changed/);
	});

	it('adds a place of one’s own, and takes it off', async () => {
		render(<MembersTab />);
		const box = await screen.findByLabelText<HTMLInputElement>('Another place');
		const add = screen.getByRole<HTMLButtonElement>('button', { name: 'Add' });
		expect(add.disabled).toBe(true);
		fireEvent.change(box, { target: { value: '  The office door ' } });
		mocks.accessPeopleLeavingAdd.mockResolvedValue(
			list([...ITEMS, item('own', 'The office door')])
		);
		fireEvent.submit(box.form!);
		await row('The office door');
		expect(mocks.accessPeopleLeavingAdd).toHaveBeenCalledWith(TOBI, 'The office door');
		await waitFor(() => expect(box.value).toBe(''));

		mocks.accessPeopleLeavingRemove.mockResolvedValue(list());
		await press('Take The office door off the list');
		await waitFor(() => expect(screen.queryByText('The office door')).toBeNull());
		// The places Ikenga knows stay on every list.
		expect(screen.queryByRole('button', { name: 'Take GitHub off the list' })).toBeNull();
	});

	it('says when the keys of the account couldn’t be read', async () => {
		mocks.accessPeopleLeaving.mockResolvedValue(list([item('service', 'github')], {}, false));
		render(<MembersTab />);
		expect(await screen.findByText(/couldn’t be read, so some may be missing/)).toBeTruthy();
	});

	it('says so when everything is settled', async () => {
		mocks.accessPeopleLeaving.mockResolvedValue(
			list([item('service', 'github', { answer: 'not_needed', answeredBy: 'ned' })], {
				leaving: { total: 1, left: 0 },
			})
		);
		render(<MembersTab />);
		expect(await screen.findByText('Wasn’t there, says ned.')).toBeTruthy();
		expect(said().textContent).toContain('Everything on this list is settled');
	});

	it('is for a person to press', async () => {
		render(<MembersTab />);
		await screen.findByText('GitHub');
		for (const b of screen.getAllByRole('button'))
			expect(b.hasAttribute('data-person-only'), b.textContent ?? '').toBe(true);
	});

	it('has nothing to show for somebody who is back', async () => {
		mocks.accessPeopleLeaving.mockRejectedValue(
			new Error('conflict: this person already has access')
		);
		render(<MembersTab />);
		expect(await screen.findByText('There’s nothing left to do here')).toBeTruthy();
	});
});
