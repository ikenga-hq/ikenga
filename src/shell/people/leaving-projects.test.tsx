// Handing over the projects of somebody who left: what the page says about each
// one, that nothing starts before a person has seen what is in it and chosen,
// and what the one who is asked sees.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	accessPeopleLeaving: vi.fn(),
	accessPeopleHandover: vi.fn(),
	accessPeopleFiles: vi.fn(),
	accessPeopleHandoverLook: vi.fn(),
	accessPeopleHandoverStart: vi.fn(),
	accessPeopleHandoverCancel: vi.fn(),
	accessPeopleHandoverKeep: vi.fn(),
	accessPeopleOffers: vi.fn(),
	accessPeopleOfferAnswer: vi.fn(),
}));

vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	...mocks,
}));
vi.mock('@tanstack/react-router', async () => (await import('./test-router')).linkOnly);

import type { Handover, HandoverProject, ProjectOffer } from '@/lib/access/client';

import { LeavingPage } from './leaving-page';
import { inOrder, projectWords } from './leaving-projects';
import { OffersToYou } from './offers-to-you';

const [NED, NKEM, ADA] = ['ned', 'nkem', 'ada'].map((n) => ({
	principalId: `p-${n}`,
	username: n,
}));
const project = (over: Partial<HandoverProject> = {}): HandoverProject => ({
	projectId: 'site',
	name: 'Client website',
	state: 'open',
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
	people: [NKEM],
	...over,
});
const handover = (...projects: HandoverProject[]): Handover => ({
	projects,
	known: true,
	candidates: [ADA, NKEM, NED],
});
const COPYING = project({ state: 'copying', to: NED, copied: 1_572_864, total: 3_145_728 });
const DONE = project({ state: 'done', to: NED, toProject: 'site-2', people: [] });

beforeEach(() => {
	mocks.accessPeopleLeaving.mockResolvedValue({
		person: {
			principalId: 'p-tobi',
			username: 'tobi',
			isAdmin: false,
			isYou: false,
			state: 'ended',
			endedAt: Date.now(),
			endedBy: 'ned',
			workStopped: true,
			keysRemoved: true,
			removed: { savedKeys: 0, givenKeys: 0, signIns: [] },
			agentsOff: true,
			agents: 0,
			leaving: { total: 2, left: 2 },
			devices: 0,
			pendingInvites: 0,
			outsideLinks: 0,
			pausedLinks: 0,
			filesDeleted: false,
			sharedProjects: [],
		},
		list: {
			items: [
				{ kind: 'service', name: 'github', answer: null, answeredAt: null, answeredBy: null },
			],
			keysKnown: true,
		},
	});
	mocks.accessPeopleHandover.mockResolvedValue(handover(project()));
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
	mocks.accessPeopleHandoverLook.mockResolvedValue({
		bytes: 3_145_728,
		files: 142,
		keyFiles: ['.env', 'deploy/id_ed25519'],
		moreKeyFiles: false,
		wholeGit: true,
	});
});
afterEach(() => {
	vi.useRealTimers();
	cleanup();
	vi.resetAllMocks();
});

const page = () => render(<LeavingPage principalId="p-tobi" me="p-ned" />);
const press = async (name: string | RegExp) =>
	fireEvent.click(await screen.findByRole('button', { name }));

describe('how a project stands', () => {
	const say = (p: HandoverProject) => projectWords(p, 'p-ned', Date.now());

	it('says who works in it, and what became of the last try', () => {
		expect(say(project())).toBe('nkem worked in it too, and can still read it.');
		expect(say(project({ people: [] }))).toBe('Nobody else works in it.');
		expect(say(project({ declinedBy: 'ada' }))).toMatch(/^ada said no to it\. nkem/);
		expect(say(project({ problem: 'there isn’t enough free space on this server' }))).toMatch(
			/^It wasn’t handed over\. There isn’t enough free space on this server\. nkem/
		);
	});

	it('says how far a copy is, and what came along', () => {
		expect(say(COPYING)).toBe('Being copied to you. 1.5 MB of 3.0 MB.');
		expect(say({ ...COPYING, to: ADA, total: 0 })).toBe('Being copied to ada. Measuring it first.');
		expect(say({ ...DONE, goingOn: 2, readOnly: 1 })).toBe(
			'Yours now. Every file was compared. 2 conversations can go on there and 1 conversation can only be read. The original is still here, closed and unchanged.'
		);
	});

	it('suggests you first, then whoever works in it', () => {
		expect(inOrder([ADA, NKEM, NED], [NKEM], 'p-ned').map((o) => [o.label, o.sub])).toEqual([
			['You', 'Copying starts at once.'],
			['nkem', 'Works in it already. They have to say yes first.'],
			['ada', 'They have to say yes first.'],
		]);
	});
});

describe('for the owner', () => {
	it('counts a project among what is left', async () => {
		page();
		await screen.findByText('Client website');
		await waitFor(() =>
			expect(screen.getAllByRole('status')[0].textContent).toContain('2 things are left')
		);
	});

	it('shows what is in it before anybody can be chosen, and offers it', async () => {
		let show: (v: unknown) => void = () => {};
		const found = await mocks.accessPeopleHandoverLook();
		mocks.accessPeopleHandoverLook.mockReturnValue(
			new Promise((r) => {
				show = r;
			})
		);
		page();
		await press('Client website: choose a new owner');
		const dialog = within(await screen.findByRole('dialog'));
		fireEvent.click(dialog.getByRole('radio', { name: 'nkem' }));
		const offer = dialog.getByRole<HTMLButtonElement>('button', { name: 'Offer it' });
		expect(offer.disabled).toBe(true);
		await act(async () => show(found));
		expect(dialog.getByText(/^142 files, 3\.0 MB/)).toBeTruthy();
		expect(dialog.getByText('deploy/id_ed25519')).toBeTruthy();
		expect(offer.disabled).toBe(false);

		mocks.accessPeopleHandoverStart.mockResolvedValue(
			handover(project({ state: 'offered', to: NKEM, offeredAt: Date.now() }))
		);
		fireEvent.click(offer);
		expect(await screen.findByText(/^Offered to nkem.*until they say yes/)).toBeTruthy();
		expect(mocks.accessPeopleHandoverStart).toHaveBeenCalledWith('p-tobi', 'site', 'p-nkem');
		expect(screen.queryByRole('dialog')).toBeNull();
	});

	it('starts nothing while nobody is chosen', async () => {
		page();
		await press('Client website: choose a new owner');
		const dialog = within(await screen.findByRole('dialog'));
		await dialog.findByText(/^142 files/);
		expect(dialog.getByRole<HTMLButtonElement>('button', { name: 'Offer it' }).disabled).toBe(true);
		fireEvent.click(dialog.getByRole('radio', { name: 'You' }));
		expect(dialog.getByRole<HTMLButtonElement>('button', { name: 'Take it over' }).disabled).toBe(
			false
		);
	});

	it('says in the window why it wasn’t started', async () => {
		page();
		await press('Client website: choose a new owner');
		const dialog = within(await screen.findByRole('dialog'));
		await dialog.findByText(/^142 files/);
		fireEvent.click(dialog.getByRole('radio', { name: 'You' }));
		mocks.accessPeopleHandoverStart.mockRejectedValue(new Error('forbidden: not yours to give'));
		fireEvent.click(dialog.getByRole('button', { name: 'Take it over' }));
		expect((await dialog.findByRole('alert')).textContent).toBe(
			'Nothing was handed over. Not yours to give.'
		);
	});

	it('follows a copy, and reads the list of keys again once it is over', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mocks.accessPeopleHandover.mockResolvedValue(handover(COPYING));
		page();
		await screen.findByText(/1\.5 MB of 3\.0 MB/);
		expect(mocks.accessPeopleLeaving).toHaveBeenCalledTimes(1);
		mocks.accessPeopleHandover.mockResolvedValue(handover(DONE));
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(await screen.findByText(/^Yours now/)).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Open Client website' })).toBeTruthy();
		await waitFor(() => expect(mocks.accessPeopleLeaving).toHaveBeenCalledTimes(2));
		expect(screen.getAllByRole('status')[0].textContent).toContain('1 thing is left');
	});

	it('keeps one closed, and undoes it', async () => {
		page();
		mocks.accessPeopleHandoverKeep.mockResolvedValue(handover(project({ state: 'kept' })));
		await press('Client website: keep it, but closed');
		expect(await screen.findByText(/^Stays here, closed/)).toBeTruthy();
		expect(mocks.accessPeopleHandoverKeep).toHaveBeenCalledWith('p-tobi', 'site', true);
		mocks.accessPeopleHandoverKeep.mockResolvedValue(handover(project()));
		await press('Client website: undo');
		await screen.findByRole('button', { name: 'Client website: choose a new owner' });
		expect(mocks.accessPeopleHandoverKeep).toHaveBeenLastCalledWith('p-tobi', 'site', false);
	});

	it('says when some may be missing', async () => {
		mocks.accessPeopleHandover.mockResolvedValue({ ...handover(), known: false });
		page();
		expect(await screen.findByText(/couldn’t be read just now/)).toBeTruthy();
		expect(screen.queryByText('tobi had no projects.')).toBeNull();
	});

	it('is for a person to press', async () => {
		page();
		await press('Client website: choose a new owner');
		const dialog = within(await screen.findByRole('dialog'));
		const name = (b: HTMLElement) => b.getAttribute('aria-label') ?? b.textContent;
		for (const b of [...document.querySelectorAll<HTMLElement>('[data-leaving-project] button')])
			expect(b.hasAttribute('data-person-only'), name(b) ?? '').toBe(true);
		expect(dialog.getByRole('button', { name: 'Offer it' }).hasAttribute('data-person-only')).toBe(
			true
		);
	});
});

describe('for whoever is asked', () => {
	const offer = (over: Partial<ProjectOffer> = {}): ProjectOffer => ({
		id: 'h1',
		name: 'Client website',
		from: 'tobi',
		offeredBy: 'ned',
		offeredAt: Date.now(),
		state: 'offered',
		projectId: null,
		copied: null,
		total: null,
		...over,
	});
	const offers = (...o: ProjectOffer[]) => ({ offers: o });

	it('isn’t there when nothing is offered', async () => {
		mocks.accessPeopleOffers.mockResolvedValue(offers());
		const { container } = render(<OffersToYou />);
		await waitFor(() => expect(mocks.accessPeopleOffers).toHaveBeenCalled());
		expect(container.innerHTML).toBe('');
	});

	it('takes one over once a person says so, and opens it when it is there', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mocks.accessPeopleOffers.mockResolvedValue(offers(offer()));
		render(<OffersToYou />);
		const yes = await screen.findByRole('button', { name: 'Client website: take it over' });
		expect(yes.hasAttribute('data-person-only')).toBe(true);
		expect(screen.getByText(/^It was tobi’s.*ned asked you/)).toBeTruthy();
		const coming = offers(offer({ state: 'copying', copied: 0, total: 0 }));
		mocks.accessPeopleOfferAnswer.mockResolvedValue(coming);
		mocks.accessPeopleOffers.mockResolvedValue(
			offers(offer({ state: 'done', projectId: 'site-2' }))
		);
		fireEvent.click(yes);
		expect(await screen.findByText(/^On its way to you/)).toBeTruthy();
		expect(mocks.accessPeopleOfferAnswer).toHaveBeenCalledWith('h1', true);
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(await screen.findByRole('button', { name: 'Open Client website' })).toBeTruthy();
	});

	it('says so when it never arrived', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mocks.accessPeopleOffers.mockResolvedValue(offers(offer({ state: 'copying', total: 0 })));
		render(<OffersToYou />);
		await screen.findByText(/^On its way/);
		mocks.accessPeopleOffers.mockResolvedValue(offers());
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect((await screen.findByRole('status')).textContent).toMatch(/couldn’t be copied/);
	});

	it('says no', async () => {
		mocks.accessPeopleOffers.mockResolvedValue(offers(offer()));
		render(<OffersToYou />);
		mocks.accessPeopleOfferAnswer.mockResolvedValue(offers());
		await press('Client website: no, thanks');
		expect((await screen.findByRole('status')).textContent).toBe(
			'You said no to Client website. ned sees that.'
		);
		expect(mocks.accessPeopleOfferAnswer).toHaveBeenCalledWith('h1', false);
	});
});
