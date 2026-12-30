// Ending somebody's access from People: who sees it, what is said before and
// after, and what is said when a part of it didn't work.

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	accessStatus: vi.fn(),
	accessMembersList: vi.fn(),
	accessPolicyGet: vi.fn(),
	accessSharesList: vi.fn(),
	accessPeopleOffers: vi.fn(),
	accessPeopleList: vi.fn(),
	accessPeopleEnd: vi.fn(),
	accessPeopleRestore: vi.fn(),
}));

vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	...mocks,
}));
vi.mock('@tanstack/react-router', async () => (await import('./test-router')).linkOnly);

import type { AccessStatus, ServerPerson } from '@/lib/access/client';
import { setShareMode } from '@/lib/transport';

import { MembersTab } from './members';
import { notFinished, readersLine, whatEnds } from './server-people-words';

const NED = '01890a5d-ac96-774b-bcce-b302099a8057';
const TOBI = '01890a5d-ac96-774b-bcce-b302099a8001';

const person = (over: Partial<ServerPerson>): ServerPerson => ({
	principalId: TOBI,
	username: 'tobi',
	isAdmin: false,
	isYou: false,
	state: 'on',
	endedAt: null,
	endedBy: null,
	workStopped: false,
	keysRemoved: false,
	removed: { savedKeys: 0, givenKeys: 0, signIns: [] },
	agentsOff: false,
	agents: 0,
	leaving: null,
	devices: 2,
	pendingInvites: 1,
	outsideLinks: 3,
	pausedLinks: 0,
	filesDeleted: false,
	sharedProjects: [
		{ projectId: 'a', name: 'site', people: ['nkem'] },
		{ projectId: 'b', name: 'mail', people: ['nkem', 'ada'] },
	],
	...over,
});
const ned = person({
	principalId: NED,
	username: 'ned',
	isAdmin: true,
	isYou: true,
	sharedProjects: [],
});
const ended = (over: Partial<ServerPerson> = {}) =>
	person({
		state: 'ended',
		endedAt: Date.now(),
		endedBy: 'ned',
		workStopped: true,
		keysRemoved: true,
		removed: { savedKeys: 2, givenKeys: 0, signIns: ['Claude'] },
		agentsOff: true,
		agents: 1,
		leaving: { total: 8, left: 5 },
		devices: 0,
		pendingInvites: 0,
		outsideLinks: 0,
		pausedLinks: 3,
		filesDeleted: false,
		...over,
	});

const status = (over: Partial<AccessStatus> = {}, isAdmin = true): AccessStatus => ({
	tier: 't1',
	store: 'ok',
	principal: { principalId: NED, username: 'ned', isAdmin },
	credential: { via: 'session', deviceId: null, tier: 'full' },
	caps: [],
	adminStrength: true,
	publicUrl: null,
	sharingEnabled: true,
	share: null,
	...over,
});

let people: ServerPerson[];
const nowIs = (p: ServerPerson) => {
	people = [ned, p];
	return Promise.resolve(p);
};

beforeEach(() => {
	people = [ned, person({})];
	mocks.accessStatus.mockResolvedValue(status());
	mocks.accessMembersList.mockResolvedValue({
		projectKey: `${NED}/default`,
		projectName: 'home',
		owner: { principalId: NED, username: 'ned' },
		counts: { members: 0, pendingInvites: 0 },
		members: [],
		invites: [],
	});
	mocks.accessPolicyGet.mockRejectedValue(new Error('not here'));
	mocks.accessSharesList.mockResolvedValue([]);
	mocks.accessPeopleOffers.mockResolvedValue({ offers: [] });
	mocks.accessPeopleList.mockImplementation(async () => ({ people }));
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	setShareMode(null);
});

const row = async (name: string) => {
	const title = await screen.findByText(name, { selector: '[data-server-person] *' });
	return within(title.closest<HTMLElement>('[data-server-person]')!);
};
const ask = async () => {
	render(<MembersTab />);
	fireEvent.click(await screen.findByRole('button', { name: 'End tobi’s access' }));
	return within(await screen.findByRole('dialog'));
};

describe('who can end somebody’s access', () => {
	it('offers it to an owner, for everyone but themselves', async () => {
		render(<MembersTab />);
		expect((await row('tobi')).getByRole('button', { name: 'End tobi’s access' })).toBeTruthy();
		const you = await row('ned');
		expect(you.queryByRole('button')).toBeNull();
		expect(you.getByText(/Only another owner can end your access/)).toBeTruthy();
	});

	it('shows nothing of it to anyone else', async () => {
		for (const [s, share] of [
			[status({}, false), false],
			[status({ tier: 't0' }), false],
			[status(), true],
		] as const) {
			mocks.accessStatus.mockResolvedValue(s);
			setShareMode(
				share
					? {
							projectKey: `${TOBI}/site`,
							projectId: 'site',
							projectName: 'site',
							ownerUsername: 'tobi',
							role: 'operator',
							scope: 'project',
						}
					: null
			);
			const { container } = render(<MembersTab />);
			await waitFor(() => expect(container.querySelector('[data-setting="members"]')).toBeTruthy());
			expect(container.querySelector('[data-state="server-people"]')).toBeNull();
			cleanup();
		}
		expect(mocks.accessPeopleList).not.toHaveBeenCalled();
	});

	it('asks for a full sign-in first, and reads nothing without one', async () => {
		mocks.accessStatus.mockResolvedValue(status({ adminStrength: false }));
		render(<MembersTab />);
		expect(
			await screen.findByText(/end somebody’s access, sign in with your password/)
		).toBeTruthy();
		expect(mocks.accessPeopleList).not.toHaveBeenCalled();
	});
});

describe('ending somebody’s access', () => {
	it('says what will happen before anything does', async () => {
		const d = await ask();
		for (const line of [
			'tobi is signed out everywhere',
			'Everything running for tobi stops',
			'Their scheduled agents are switched off',
			'Their saved keys and AI sign-ins are removed from the server',
			'Everything others shared with tobi ends',
			'Their spending limit counts as zero',
			'Their invite is cancelled',
			'Their 3 outside links are paused',
			'nkem and ada keep reading the 2 projects tobi shares',
			'Their projects, conversations and files stay.',
		])
			expect(d.getByText(line)).toBeTruthy();
		expect(document.activeElement).toBe(d.getByRole('button', { name: 'Cancel' }));
		fireEvent.click(d.getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(mocks.accessPeopleEnd).not.toHaveBeenCalled();
	});

	it('leaves out what somebody doesn’t have', () => {
		const p = person({ devices: 0, pendingInvites: 0, outsideLinks: 0, sharedProjects: [] });
		expect(whatEnds(p).map((l) => l.what)).toEqual([
			'tobi is signed out everywhere',
			'Everything running for tobi stops',
			'Their scheduled agents are switched off',
			'Their saved keys and AI sign-ins are removed from the server',
			'Everything others shared with tobi ends',
			'Their spending limit counts as zero',
		]);
		const owner = whatEnds(person({ isAdmin: true })).map((l) => l.more);
		expect(owner.some((m) => /no longer an owner of this server/.test(m))).toBe(true);
		const one = [{ projectId: 'a', name: 'site', people: ['nkem'] }];
		expect(readersLine(person({ sharedProjects: one }), 'keep')).toBe(
			'nkem keeps reading site, which tobi shares'
		);
	});

	it('is a person’s to press, not an agent’s or a package’s', async () => {
		const d = await ask();
		const go = d.getByRole('button', { name: 'End access now' });
		expect(go.hasAttribute('data-person-only')).toBe(true);
	});

	it('ends it, and says what it did', async () => {
		const d = await ask();
		mocks.accessPeopleEnd.mockImplementation(() => nowIs(ended()));
		fireEvent.click(d.getByRole('button', { name: 'End access now' }));
		expect(
			await screen.findByText(/^tobi no longer has access\. Everything of theirs has stopped/)
		).toBeTruthy();
		expect(mocks.accessPeopleEnd).toHaveBeenCalledWith(TOBI);
		const tobi = await row('tobi');
		expect(
			tobi.getByText(
				'Access ended just now by ned. nkem and ada can still read the 2 projects tobi shares.'
			)
		).toBeTruthy();
		expect(
			tobi.getByText(
				'Removed 2 keys and the sign-in to Claude. Switched off 1 scheduled agent. Paused 3 outside links.'
			)
		).toBeTruthy();
		expect(screen.queryByText(/isn’t finished/)).toBeNull();
	});

	it('names each part that didn’t work, and tries it again', async () => {
		const d = await ask();
		const none = { savedKeys: 0, givenKeys: 0, signIns: [] };
		mocks.accessPeopleEnd.mockImplementationOnce(() =>
			nowIs(ended({ keysRemoved: false, removed: none, agentsOff: false, agents: 0 }))
		);
		fireEvent.click(d.getByRole('button', { name: 'End access now' }));
		expect(await screen.findByText('Ending tobi’s access isn’t finished')).toBeTruthy();
		expect(
			screen.getByText('Some of their saved keys and AI sign-ins may still be on the server.')
		).toBeTruthy();
		expect(
			screen.getByText('Some of their scheduled agents may still be switched on.')
		).toBeTruthy();
		expect(screen.queryByText('Some of their work may still be running.')).toBeNull();
		expect(screen.queryByText(/Everything of theirs has stopped/)).toBeNull();
		expect(screen.queryByText(/Removed|Switched off/)).toBeNull();
		mocks.accessPeopleEnd.mockImplementationOnce(() => nowIs(ended()));
		const again = screen.getByRole('button', { name: 'Try again' });
		await waitFor(() => expect(again.hasAttribute('disabled')).toBe(false));
		fireEvent.click(again);
		expect(await screen.findByText(/Everything of theirs has stopped/)).toBeTruthy();
		expect(screen.queryByText(/isn’t finished/)).toBeNull();
		expect(mocks.accessPeopleEnd).toHaveBeenCalledTimes(2);
	});

	it('counts work that may still run as not finished', () => {
		expect(notFinished(ended({ workStopped: false }))).toEqual([
			'Some of their work may still be running.',
		]);
		expect(notFinished(ended())).toEqual([]);
		expect(notFinished(person({}))).toEqual([]);
	});

	it('never says it ended when the server refused or didn’t answer', async () => {
		const d = await ask();
		mocks.accessPeopleEnd.mockRejectedValueOnce(new Error('forbidden: only the owner can'));
		fireEvent.click(d.getByRole('button', { name: 'End access now' }));
		expect((await d.findByRole('alert')).textContent).toMatch(/^tobi still has access\./);
		mocks.accessPeopleEnd.mockRejectedValueOnce(new Error('Failed to fetch'));
		fireEvent.click(await d.findByRole('button', { name: 'End access now' }));
		await waitFor(() => expect(d.getByRole('alert').textContent).toMatch(/^Couldn’t confirm this/));
		expect(screen.queryByText(/no longer has access/)).toBeNull();
	});

	it('doesn’t know how far it got when the server failed inside', async () => {
		const d = await ask();
		mocks.accessPeopleEnd.mockRejectedValueOnce(new Error('internal: something broke'));
		fireEvent.click(d.getByRole('button', { name: 'End access now' }));
		expect((await d.findByRole('alert')).textContent).toMatch(/^Couldn’t confirm this/);
	});

	it('leaves an account that was turned off on the server alone', async () => {
		people = [ned, person({ state: 'off' })];
		render(<MembersTab />);
		const tobi = await row('tobi');
		expect(tobi.getByText(/Turned off on the server itself/)).toBeTruthy();
		expect(tobi.queryByRole('button')).toBeNull();
	});
});

describe('bringing somebody back', () => {
	const open = async (p = ended()) => {
		people = [ned, p];
		render(<MembersTab />);
		fireEvent.click(await screen.findByRole('button', { name: 'Bring tobi back' }));
		return within(await screen.findByRole('dialog'));
	};
	const type = (d: Awaited<ReturnType<typeof open>>, password: string, again = password) => {
		fireEvent.change(d.getByLabelText('New password for tobi'), { target: { value: password } });
		fireEvent.change(d.getByLabelText('New password again'), { target: { value: again } });
		fireEvent.click(d.getByRole('button', { name: 'Bring back' }));
	};

	it('says what doesn’t come back by itself', async () => {
		const d = await open();
		expect(d.getByText(/signs in with a new password and pairs their devices again/)).toBeTruthy();
		const rest = d.getByText(/The rest doesn’t come back by itself/).textContent;
		for (const part of [
			/own keys and AI sign-ins/,
			/scheduled agents/,
			/new invites/,
			/outside links stay paused/,
		])
			expect(rest).toMatch(part);
	});

	it('needs a new password, typed twice', async () => {
		const d = await open();
		type(d, 'too short');
		expect(await d.findByText('Use 12 characters or more.')).toBeTruthy();
		type(d, 'made-up-password-1', 'made-up-password-2');
		expect(await d.findByText(/These don’t match/)).toBeTruthy();
		expect(mocks.accessPeopleRestore).not.toHaveBeenCalled();
		expect(d.getByRole('button', { name: 'Bring back' }).hasAttribute('data-person-only')).toBe(
			true
		);

		mocks.accessPeopleRestore.mockImplementation(() => nowIs(person({ devices: 0 })));
		type(d, 'made-up-password-1');
		expect(await screen.findByText('tobi has access again, with the new password.')).toBeTruthy();
		expect(mocks.accessPeopleRestore).toHaveBeenCalledWith(TOBI, 'made-up-password-1');
		expect(screen.getByRole('button', { name: 'End tobi’s access' })).toBeTruthy();
	});

	it('forgets a typed password when it is closed', async () => {
		const d = await open();
		fireEvent.change(d.getByLabelText('New password for tobi'), {
			target: { value: 'made-up-password-1' },
		});
		fireEvent.click(d.getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		fireEvent.click(screen.getByRole('button', { name: 'Bring tobi back' }));
		const field = within(await screen.findByRole('dialog')).getByLabelText('New password for tobi');
		expect((field as HTMLInputElement).value).toBe('');
	});

	it('says so when the server refuses', async () => {
		const d = await open();
		mocks.accessPeopleRestore.mockRejectedValueOnce(new Error('forbidden: only the owner can'));
		type(d, 'made-up-password-1');
		expect((await d.findByRole('alert')).textContent).toMatch(/^tobi still has no access\./);
	});
});

describe('a teammate of theirs', () => {
	it('is told the project can only be read for now', async () => {
		mocks.accessStatus.mockResolvedValue(status({}, false));
		mocks.accessSharesList.mockResolvedValue([
			{
				projectKey: `${TOBI}/site`,
				ownerPrincipalId: TOBI,
				ownerUsername: 'tobi',
				projectId: 'site',
				projectName: 'site',
				role: 'operator',
				scope: 'project',
				artifactPath: null,
				expiresAt: null,
				addedAt: 1,
				readOnly: true,
			},
		]);
		render(<MembersTab />);
		expect(
			await screen.findByText(/You can only read it for now: tobi no longer has access/)
		).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Open site' })).toBeTruthy();
	});
});

describe('what is left once an access has ended', () => {
	it('says how much is left, and opens the list', async () => {
		people = [ned, ended()];
		render(<MembersTab />);
		const tobi = await row('tobi');
		expect(tobi.getByText(/^5 of 8 things left for you/)).toBeTruthy();
		expect(
			tobi.getByRole('link', { name: 'What is left to do for tobi' }).getAttribute('href')
		).toBe(`/settings/members?leaving=${TOBI}`);
	});

	it('says so once all of it is settled', async () => {
		people = [ned, ended({ leaving: { total: 8, left: 0 } })];
		render(<MembersTab />);
		const tobi = await row('tobi');
		expect(tobi.getByText('Everything that was left for you is settled.')).toBeTruthy();
		expect(tobi.getByRole('link').textContent).toBe('See the list');
	});
});
