// People, one person, inviting and roles (G-ACCESS §4, §4.5.5, §7.2): what each
// page shows, and what it may say when a read or a change didn't work.

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	accessStatus: vi.fn(),
	accessMembersList: vi.fn(),
	accessMemberSetRole: vi.fn(),
	accessMemberRemove: vi.fn(),
	accessMemberRestore: vi.fn(),
	accessInviteRevoke: vi.fn(),
	accessInviteIssue: vi.fn(),
	accessPolicyGet: vi.fn(),
	accessPolicySetCell: vi.fn(),
	accessPolicySetOwnerApproval: vi.fn(),
	accessSharesList: vi.fn(),
	accessDevicesList: vi.fn(),
	accessRoutingGet: vi.fn(),
	accessFileLinksAdminList: vi.fn(),
	accessFileLinkAdminRevoke: vi.fn(),
}));

vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	...mocks,
}));
vi.mock('@tanstack/react-router', async () => (await import('./test-router')).linkOnly);

import { CAPS } from '@/lib/access/caps.gen';
import type { AccessStatus } from '@/lib/access/client';
import { useShellStore } from '@/lib/shell/shell-store';
import type { Project } from '@/lib/tauri-cmd';
import { setShareMode } from '@/lib/transport';

import { InviteDialog, inviteArgs, inviteProblems } from './invite-dialog';
import { MembersTab } from './members';
import {
	type MembersList,
	NO_FOLDER_REASON,
	personName,
	type Roles,
	roleSentence,
	SOLO_DISABLED_REASON,
	shareDisabledReason,
} from './members-model';
import { cellEditable, defaultMatrix, type Matrix, PoliciesTab } from './policies';
import { setSearch } from './test-router';

const OWNER = '01890a5d-ac96-774b-bcce-b302099a8057';

function t1Status(adminStrength = true): AccessStatus {
	return {
		tier: 't1',
		store: 'ok',
		principal: { principalId: OWNER, username: 'nedjamez', isAdmin: false },
		credential: { via: 'session', deviceId: null, tier: 'full' },
		caps: ['files', 'sessions', 'dispatch', 'approve', 'install', 'settings', 'secrets'],
		adminStrength,
		publicUrl: null,
		sharingEnabled: true,
		share: null,
	};
}

const LIST: MembersList = {
	projectKey: `${OWNER}/default`,
	projectName: 'royalti-co',
	owner: { principalId: OWNER, username: 'nedjamez' },
	counts: { members: 2, pendingInvites: 1 },
	members: [
		{
			principalId: '01890a5d-ac96-774b-bcce-b302099a8001',
			username: 'ada',
			role: 'operator',
			scope: 'project',
			artifactPath: null,
			expiresAt: null,
			addedAt: 1_000,
			lastActiveAt: null,
			weeklySpendCapCents: null,
		},
		{
			principalId: '01890a5d-ac96-774b-bcce-b302099a8002',
			username: null,
			role: 'guest',
			scope: 'artifact',
			artifactPath: 'plans/shell/board.html',
			expiresAt: Date.now() + 4 * 86_400_000,
			addedAt: 2_000,
			lastActiveAt: null,
			weeklySpendCapCents: null,
		},
	],
	invites: [
		{
			inviteId: 'inv-1',
			label: 'tomi@example.com',
			mode: 'email',
			role: 'reviewer',
			scope: 'project',
			artifactPath: null,
			issuedAt: Date.now() - 2 * 86_400_000,
			issuedBy: OWNER,
			expiresAt: Date.now() + 86_400_000,
			memberExpiresAt: null,
			allowNewAccount: false,
			state: 'pending',
		},
	],
};

beforeEach(() => {
	setSearch({});
	mocks.accessStatus.mockResolvedValue(t1Status());
	mocks.accessMembersList.mockResolvedValue(LIST);
	mocks.accessSharesList.mockResolvedValue([]);
	mocks.accessPolicyGet.mockResolvedValue({
		matrix: defaultMatrix(),
		ownerApprovalRequired: true,
	});
	mocks.accessRoutingGet.mockResolvedValue({ mode: 'any_approve', deviceId: null });
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	setShareMode(null);
});

describe('who may do what', () => {
	it('names people the server has no username for', () => {
		expect(personName({ username: null, principalId: OWNER })).toBe('Account 01890a5d');
	});

	it('decides who may invite, one computer first', () => {
		const base = {
			tier: 't1' as const,
			adminStrength: true,
			shareRole: null,
			inShare: false,
			hasFolder: true,
		};
		expect(shareDisabledReason(base)).toBeNull();
		expect(shareDisabledReason({ ...base, hasFolder: false })).toBe(NO_FOLDER_REASON);
		// T0 keeps its own reason, folder or not.
		expect(shareDisabledReason({ ...base, tier: 't0', hasFolder: false })).toBe(
			SOLO_DISABLED_REASON
		);
		expect(shareDisabledReason({ ...base, adminStrength: false, hasFolder: false })).toBe(
			'Sign in with your password, or use a device with full control.'
		);
		// Status not loaded yet: not a blocker.
		expect(shareDisabledReason({ ...base, adminStrength: null })).toBeNull();
		expect(shareDisabledReason({ ...base, inShare: true, shareRole: 'reviewer' })).toBe(
			'Only the owner and operators can invite people.'
		);
		expect(
			shareDisabledReason({ ...base, inShare: true, shareRole: 'operator', hasFolder: false })
		).toBeNull();
	});

	const roles = (ownerApproval = true, change?: (m: Matrix) => void): Roles => {
		const m = defaultMatrix();
		change?.(m);
		return {
			caps: (role) => CAPS.filter((c) => m[role][c] === 'allowed'),
			ownerApproval,
			failed: false,
		};
	};
	const one = (role: 'operator' | 'reviewer' | 'guest', r: Roles) =>
		roleSentence('Jo', { role, scope: 'artifact' }, r);
	const WHOLE = 'Can also answer agents’ requests for the whole project.';

	it.each([
		['an Operator', 'operator', roles(), true],
		['a Reviewer', 'reviewer', roles(), false],
		['a Guest', 'guest', roles(), false],
		[
			'a Guest where Guests answer requests',
			'guest',
			roles(true, (m) => {
				m.guest.approve = 'allowed';
			}),
			true,
		],
		[
			'an Operator where Operators don’t',
			'operator',
			roles(true, (m) => {
				m.operator.approve = 'withheld';
			}),
			false,
		],
	] as const)('one file, %s: says they answer requests only when they do', (_n, role, r, yes) => {
		expect(one(role, r).includes(WHOLE)).toBe(yes);
	});

	it('one file: says which requests stay with the owner', () => {
		expect(one('operator', roles(true))).toContain(
			'Requests that involve secrets always go to the owner, and so do other sensitive ones'
		);
		const off = one('operator', roles(false));
		expect(off).toContain('Requests that involve secrets always go to the owner.');
		expect(off).not.toContain('sensitive');
	});

	it('one file: says so when the role couldn’t be read, and claims nothing', () => {
		const said = one('operator', { caps: null, ownerApproval: true, failed: true });
		expect(said).toContain('Couldn’t check whether this role can also answer');
		expect(said).not.toContain(WHOLE);
	});
});

describe('on one computer', () => {
	it('shows you, and that inviting needs a server; the list is never asked for', async () => {
		mocks.accessStatus.mockRejectedValue(new Error('store_unavailable: no store'));
		mocks.accessDevicesList.mockRejectedValue(new Error('store_unavailable: no store'));
		render(<MembersTab />);
		expect(await screen.findByText('Inviting people needs an Ikenga server')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Invite someone' })).toBeNull();
		expect(mocks.accessMembersList).not.toHaveBeenCalled();
		// The devices couldn't be read: it says so.
		expect((await screen.findByRole('alert')).textContent).toContain(
			'Couldn’t read your paired devices'
		);
	});
});

const WHOLE_PROJECT = 'Can also answer agents’ requests for the whole project.';

describe('on a server', () => {
	it('lists the people, the fixed owner and the invitations', async () => {
		const { container } = render(<MembersTab />);
		expect(await screen.findByText('ada')).toBeTruthy();
		expect(screen.getByText('3 people')).toBeTruthy();
		const owner = container.querySelector('[data-member="owner"]');
		expect(owner?.textContent).toContain('nedjamez');
		expect(owner?.textContent).toContain('Fixed');
		const guest = container.querySelector('[data-member="guest"]');
		expect(guest?.textContent).toContain('plans/shell/board.html');
		expect(guest?.textContent).toContain('In 4 days');
		expect(guest?.textContent).toContain('not here yet');
		expect(screen.getByText('tomi@example.com')).toBeTruthy();
	});

	it('a failed read is never "only you"', async () => {
		mocks.accessMembersList.mockRejectedValue(new Error('internal: broken'));
		render(<MembersTab />);
		expect(await screen.findByText('Couldn’t load who has access')).toBeTruthy();
		expect(screen.queryByText('Only you so far')).toBeNull();
	});

	it('says so when there is only you', async () => {
		mocks.accessMembersList.mockResolvedValue({ ...LIST, members: [], invites: [] });
		render(<MembersTab />);
		expect(await screen.findByText('Only you so far')).toBeTruthy();
	});

	it('removes someone after a question, with ten seconds to undo', async () => {
		mocks.accessMemberRemove.mockImplementation(async () => {
			mocks.accessMembersList.mockResolvedValue({ ...LIST, members: LIST.members.slice(1) });
			return {};
		});
		mocks.accessMemberRestore.mockResolvedValue({});
		render(<MembersTab />);
		fireEvent.click(await screen.findByRole('button', { name: 'Remove ada' }));
		const dialog = await screen.findByRole('dialog', { name: 'Remove ada from royalti-co?' });
		expect(dialog.textContent).toContain('This page can’t tell how many are on');
		fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		await waitFor(() =>
			expect(mocks.accessMemberRemove).toHaveBeenCalledWith('default', LIST.members[0]!.principalId)
		);
		expect(await screen.findByText('ada no longer has access.')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Remove ada' })).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
		await waitFor(() => expect(mocks.accessMemberRestore).toHaveBeenCalled());
	});

	const admin = () => {
		const s = t1Status();
		return { ...s, principal: { ...s.principal, isAdmin: true } };
	};
	const askRemove = async () => {
		render(<MembersTab />);
		fireEvent.click(await screen.findByRole('button', { name: 'Remove ada' }));
		return screen.findByRole('dialog');
	};

	it('an admin sees how many links stay on; turning them off is ticked by hand', async () => {
		mocks.accessStatus.mockResolvedValue(admin());
		mocks.accessFileLinksAdminList.mockResolvedValue({ links: [{}, {}] });
		mocks.accessMemberRemove.mockResolvedValue({});
		const dialog = await askRemove();
		const tick = await within(dialog).findByRole('checkbox', { name: 'Also turn off all 2 links' });
		expect((tick as HTMLInputElement).checked).toBe(false);
		fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		expect(await screen.findByText('ada no longer has access.')).toBeTruthy();
		expect(mocks.accessFileLinkAdminRevoke).not.toHaveBeenCalled();
	});

	it('turns the links off after the removal, and reads them again', async () => {
		mocks.accessStatus.mockResolvedValue(admin());
		mocks.accessFileLinksAdminList.mockResolvedValue({ links: [{}, {}] });
		mocks.accessMemberRemove.mockResolvedValue({});
		mocks.accessFileLinkAdminRevoke.mockImplementation(async () => {
			mocks.accessFileLinksAdminList.mockResolvedValue({ links: [] });
			return { revoked: 2 };
		});
		const dialog = await askRemove();
		fireEvent.click(await within(dialog).findByRole('checkbox'));
		fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		expect(await screen.findByText(/2 links are off, and Undo won’t turn them on/)).toBeTruthy();
		expect(mocks.accessFileLinkAdminRevoke).toHaveBeenCalledWith({
			ownerPrincipalId: LIST.members[0]!.principalId,
		});
	});

	it('removed but the links failed: says each, and Undo is still there', async () => {
		mocks.accessStatus.mockResolvedValue(admin());
		mocks.accessFileLinksAdminList.mockResolvedValue({ links: [{}] });
		mocks.accessMemberRemove.mockResolvedValue({});
		mocks.accessFileLinkAdminRevoke.mockRejectedValue(new Error('internal: busy'));
		const dialog = await askRemove();
		fireEvent.click(
			await within(dialog).findByRole('checkbox', { name: 'Also turn off that link' })
		);
		fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		expect((await screen.findByRole('alert')).textContent).toBe(
			'ada no longer has access, but links they made may still be on. Busy. Check in Links to files.'
		);
		expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
	});

	it('says when an admin’s count couldn’t be read', async () => {
		mocks.accessStatus.mockResolvedValue(admin());
		mocks.accessFileLinksAdminList.mockRejectedValue(new Error('internal: busy'));
		const dialog = await askRemove();
		expect(await within(dialog).findByText(/Couldn’t read how many are on/)).toBeTruthy();
		expect(within(dialog).queryByRole('checkbox')).toBeNull();
	});

	it('on one person’s page, Undo outlasts them', async () => {
		setSearch({ person: LIST.members[0]!.principalId });
		mocks.accessMemberRemove.mockImplementation(async () => {
			mocks.accessMembersList.mockResolvedValue({ ...LIST, members: LIST.members.slice(1) });
			return {};
		});
		mocks.accessMemberRestore.mockResolvedValue({});
		render(<MembersTab />);
		fireEvent.click(await screen.findByRole('button', { name: 'Remove from royalti-co' }));
		const dialog = await screen.findByRole('dialog');
		fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		expect(await screen.findByText('This person has no access to royalti-co')).toBeTruthy();
		fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
		await waitFor(() => expect(mocks.accessMemberRestore).toHaveBeenCalled());
	});

	it('someone limited to one file: each role in the menu says what it adds', async () => {
		mocks.accessMembersList.mockResolvedValue({
			...LIST,
			members: [{ ...LIST.members[0]!, role: 'reviewer', scope: 'artifact', artifactPath: 'a.md' }],
		});
		render(<MembersTab />);
		const menu = await screen.findByRole('button', { name: /role: Reviewer/ });
		await waitFor(() => expect(mocks.accessPolicyGet).toHaveBeenCalled());
		fireEvent.keyDown(menu, { key: 'Enter' });
		const operator = await screen.findByRole('menuitemradio', { name: /^Operator/ });
		await waitFor(() => expect(operator.textContent).toContain(WHOLE_PROJECT));
		expect(screen.getByRole('menuitemradio', { name: /^Reviewer/ }).textContent).not.toContain(
			WHOLE_PROJECT
		);
	});

	it('a refused removal says they still have access, with no undo', async () => {
		mocks.accessMemberRemove.mockRejectedValue(new Error('audit_unavailable: broken'));
		render(<MembersTab />);
		fireEvent.click(await screen.findByRole('button', { name: 'Remove ada' }));
		const dialog = await screen.findByRole('dialog');
		fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		expect((await within(dialog).findByRole('alert')).textContent).toMatch(
			/^ada still has access\. The audit log is damaged/
		);
		expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
	});

	it('asks before a Guest gets the whole project and loses the end date', async () => {
		mocks.accessMemberSetRole.mockResolvedValue({});
		render(<MembersTab />);
		const menu = await screen.findByRole('button', { name: /role: Guest/ });
		fireEvent.keyDown(menu, { key: 'Enter' });
		fireEvent.click(await screen.findByRole('menuitemradio', { name: /^Reviewer/ }));
		const dialog = await screen.findByRole('dialog', { name: /Open all of royalti-co/ });
		expect(dialog.textContent).toContain('That end date goes away');
		expect(mocks.accessMemberSetRole).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole('button', { name: 'Make Reviewer' }));
		await waitFor(() =>
			expect(mocks.accessMemberSetRole).toHaveBeenCalledWith({
				projectId: 'default',
				principalId: LIST.members[1]!.principalId,
				role: 'reviewer',
			})
		);
	});

	// Gap audit 2026-10-06 rank 2: a share is confined to the project's folder
	// (G-ACCESS §4.5.4), so the folderless Default can't be shared — say so
	// up front instead of failing the invite.
	it('T1: inviting is off on a project with no folder, with the reason', async () => {
		const project = (id: string, root_path: string | null): Project => ({
			id,
			display_name: id === 'default' ? 'Default' : id,
			root_path,
			icon: null,
			color: null,
			description: null,
			position: 0,
			is_default: id === 'default',
			created_at: 0,
			archived_at: null,
		});
		const before = useShellStore.getState();
		useShellStore.setState({
			activeProjectId: 'default',
			projects: [project('default', null), project('music', '/srv/music')],
		});
		try {
			mocks.accessStatus.mockResolvedValue(t1Status());
			mocks.accessMembersList.mockResolvedValue({ ...LIST, members: [], invites: [] });
			mocks.accessSharesList.mockResolvedValue([]);
			render(<MembersTab />);
			expect(await screen.findByText(new RegExp(NO_FOLDER_REASON))).toBeTruthy();
			for (const button of screen.getAllByRole('button', { name: 'Invite someone' })) {
				expect((button as HTMLButtonElement).disabled).toBe(true);
			}
		} finally {
			useShellStore.setState({
				activeProjectId: before.activeProjectId,
				projects: before.projects,
			});
		}
	});

	it('cancels an invitation, and says when it couldn’t', async () => {
		mocks.accessInviteRevoke.mockRejectedValueOnce(
			new Error('conflict: the invite was already accepted')
		);
		render(<MembersTab />);
		const cancel = await screen.findByRole('button', {
			name: 'Cancel invitation for tomi@example.com',
		});
		fireEvent.click(cancel);
		expect((await screen.findByRole('alert')).textContent).toBe(
			'This changed in the meantime. The invite was already accepted.'
		);
		mocks.accessInviteRevoke.mockResolvedValue({});
		fireEvent.click(cancel);
		await waitFor(() => expect(mocks.accessInviteRevoke).toHaveBeenLastCalledWith('inv-1'));
		expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
	});

	it('a Reviewer in someone else’s project sees only themselves, and why', async () => {
		setShareMode({
			projectKey: `${OWNER}/p`,
			projectId: 'p',
			projectName: 'harbour-site',
			ownerUsername: 'mina',
			role: 'reviewer',
			scope: 'project',
		});
		render(<MembersTab />);
		expect(await screen.findByText('You can’t see who else has access')).toBeTruthy();
		expect(screen.getByText(/Ask mina to change your role/)).toBeTruthy();
		expect(mocks.accessMembersList).not.toHaveBeenCalled();
		expect(screen.queryByRole('button', { name: 'Invite someone' })).toBeNull();
	});

	it('?person= opens one of them; folders and links are for server admins', async () => {
		setSearch({ person: LIST.members[0]!.principalId });
		render(<MembersTab />);
		expect(await screen.findByRole('heading', { level: 1, name: 'ada' })).toBeTruthy();
		expect(
			await screen.findByText(/They can read files, watch sessions, change files and answer/)
		).toBeTruthy();
		expect(screen.queryByText(/^Folders on/)).toBeNull();
		expect(mocks.accessFileLinksAdminList).not.toHaveBeenCalled();
	});
});

describe('inviting someone', () => {
	const form = {
		who: 'tomi@example.com',
		role: 'reviewer' as const,
		scope: 'project' as const,
		path: '',
		days: 7,
	};
	it('asks the server for exactly what was chosen', () => {
		expect(inviteArgs(form, 'p', 1_000)).toEqual({
			projectId: 'p',
			mode: 'email',
			inviteeLabel: 'tomi@example.com',
			role: 'reviewer',
			scope: 'project',
			memberExpiresAt: 1_000 + 7 * 86_400_000,
		});
		const never = inviteArgs({ ...form, who: ' Tomi ', days: null }, 'p', 1_000);
		expect(never).toMatchObject({ mode: 'link', inviteeLabel: 'Tomi' });
		expect(never).not.toHaveProperty('memberExpiresAt');
		// A Guest gets one file, whatever was chosen before.
		expect(inviteArgs({ ...form, role: 'guest', path: ' a.md ' }, 'p', 0)).toMatchObject({
			scope: 'artifact',
			artifactPath: 'a.md',
		});
	});
	it('names what is missing', () => {
		expect(inviteProblems(form)).toEqual({});
		expect(inviteProblems({ ...form, who: ' ' }).who).toBeTruthy();
		expect(inviteProblems({ ...form, role: 'guest' }).path).toMatch(/Which file/);
		expect(inviteProblems({ ...form, scope: 'artifact', path: '../x' }).path).toMatch(/folder/);
	});

	it('shows the link once, and that they need an account first', async () => {
		mocks.accessInviteIssue.mockResolvedValue({
			inviteId: 'inv-2',
			url: '/remote/invite#t=iki1.x.y',
			expiresAt: Date.now() + 7 * 86_400_000,
			allowNewAccount: false,
		});
		const onIssued = vi.fn();
		render(
			<InviteDialog
				projectId="default"
				projectName="royalti-co"
				onClose={() => {}}
				onIssued={onIssued}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: 'Create link' }));
		expect(mocks.accessInviteIssue).not.toHaveBeenCalled();
		fireEvent.change(screen.getByLabelText('Who is it for?'), { target: { value: 'Tomi' } });
		fireEvent.click(screen.getByRole('button', { name: 'Create link' }));
		expect(await screen.findByRole('dialog', { name: 'Send this link to Tomi' })).toBeTruthy();
		expect((screen.getByLabelText('Invitation link') as HTMLInputElement).value).toMatch(
			/iki1\.x\.y$/
		);
		expect(screen.getByText(/They need an account on/)).toBeTruthy();
		expect(screen.getByText(/stops working in 7 days/)).toBeTruthy();
		expect(onIssued).toHaveBeenCalled();
	});

	it('one file: says before the link is made that the role answers requests', async () => {
		render(<InviteDialog projectId="p" projectName="p" onClose={() => {}} />);
		fireEvent.click(screen.getByRole('radio', { name: 'Operator' }));
		expect(screen.queryByText(new RegExp(WHOLE_PROJECT))).toBeNull();
		fireEvent.click(screen.getByRole('radio', { name: 'One file' }));
		expect(await screen.findByText(new RegExp(WHOLE_PROJECT))).toBeTruthy();
		fireEvent.click(screen.getByRole('radio', { name: 'Reviewer' }));
		expect(screen.queryByText(new RegExp(WHOLE_PROJECT))).toBeNull();
	});

	it('waits to know what the role allows before making a one-file link', () => {
		mocks.accessPolicyGet.mockReturnValue(new Promise(() => {}));
		render(<InviteDialog projectId="p" projectName="p" file="a.md" onClose={() => {}} />);
		const create = screen.getByRole('button', { name: 'Create link' });
		expect((create as HTMLButtonElement).disabled).toBe(true);
	});

	it('starts at seven days, and a Guest can’t have "Never"', () => {
		render(<InviteDialog projectId="p" projectName="p" onClose={() => {}} />);
		const select = screen.getByLabelText('Access ends') as HTMLSelectElement;
		expect(select.value).toBe('7');
		fireEvent.change(select, { target: { value: 'never' } });
		fireEvent.click(screen.getByRole('radio', { name: 'Guest' }));
		expect(select.value).toBe('7');
		expect(within(select).queryByText('Never')).toBeNull();
	});
});

describe('roles', () => {
	it('the usual table: the owner may do all, secrets never for anyone else', () => {
		const m = defaultMatrix();
		expect(Object.values(m.owner).every((v) => v === 'allowed')).toBe(true);
		expect([m.operator.secrets, m.reviewer.secrets, m.guest.secrets]).toEqual([
			'never',
			'never',
			'never',
		]);
		expect(cellEditable('owner', 'files')).toBe(false);
		expect(cellEditable('operator', 'secrets')).toBe(false);
		expect(cellEditable('reviewer', 'dispatch')).toBe(true);
	});

	it('on one computer: an example, with nothing to change', async () => {
		mocks.accessStatus.mockRejectedValue(new Error('store_unavailable: x'));
		render(<PoliciesTab />);
		expect(await screen.findByText('Roles need an Ikenga server')).toBeTruthy();
		expect(screen.queryByRole('switch')).toBeNull();
		expect(screen.queryByRole('checkbox')).toBeNull();
		expect(mocks.accessPolicyGet).not.toHaveBeenCalled();
	});

	it('the owner changes one permission, and who answers sensitive requests', async () => {
		const next = defaultMatrix();
		next.reviewer.dispatch = 'allowed';
		mocks.accessPolicySetCell.mockResolvedValue(next);
		mocks.accessPolicySetOwnerApproval.mockResolvedValue({});
		render(<PoliciesTab />);
		const cell = await screen.findByRole('checkbox', { name: 'Reviewer: Change files' });
		await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(18));
		fireEvent.click(cell);
		await waitFor(() =>
			expect(mocks.accessPolicySetCell).toHaveBeenCalledWith(
				'default',
				'reviewer',
				'dispatch',
				true
			)
		);
		await waitFor(() => expect((cell as HTMLInputElement).checked).toBe(true));
		expect(screen.queryByRole('checkbox', { name: /Read secrets/ })).toBeNull();
		fireEvent.click(
			screen.getByRole('switch', { name: 'Sensitive requests come only to the owner' })
		);
		await waitFor(() =>
			expect(mocks.accessPolicySetOwnerApproval).toHaveBeenCalledWith('default', false)
		);
		expect(screen.getByText(/can answer all of these except secrets/)).toBeTruthy();
		// Nothing enforces a spending cap, so none is offered, not even greyed out.
		expect(screen.queryByText(/spend/i)).toBeNull();
	});

	it('a refused change goes back, and says so', async () => {
		mocks.accessPolicySetCell.mockRejectedValue(new Error('forbidden: owner only'));
		render(<PoliciesTab />);
		const cell = await screen.findByRole('checkbox', { name: 'Guest: Read files' });
		fireEvent.click(cell);
		expect((await screen.findByRole('alert')).textContent).toBe(
			'Guest, read files wasn’t changed. Owner only.'
		);
		expect((cell as HTMLInputElement).checked).toBe(false);
	});

	it('doesn’t show the usual table when this project’s couldn’t be read', async () => {
		mocks.accessPolicyGet.mockRejectedValue(new Error('internal: broken'));
		render(<PoliciesTab />);
		expect(await screen.findByText('Couldn’t load what each role may do')).toBeTruthy();
		expect(screen.queryByRole('table')).toBeNull();
	});
});
