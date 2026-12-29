// G-ACCESS §4.5.2 (WP-76): in share mode every RPC carries `X-Ikenga-Share`
// and every WebSocket URL `?share=`; the selector never authenticates.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	__resetShareModeForTests,
	currentShare,
	isReadOnlyShare,
	setShareMode,
	shareQueryParam,
	WebRemoteTransport,
} from './index';

const KEY = '01890a5d-ac96-774b-bcce-b302099a8057/royalti-co';
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
	sessionStorage.clear();
	__resetShareModeForTests();
	fetchMock.mockReset();
	fetchMock.mockImplementation(
		async () => new Response(JSON.stringify({ ok: true, data: 1 }), { status: 200 })
	);
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
	setShareMode(null);
});

describe('isReadOnlyShare', () => {
	const share = (role: 'operator' | 'reviewer' | 'guest') =>
		setShareMode({
			projectKey: KEY,
			projectId: 'royalti-co',
			projectName: 'Royalti',
			ownerUsername: 'ada',
			role,
			scope: 'artifact',
			artifactPath: 'notes.md',
		});

	it('is false in your own workspace and in an Operator share', () => {
		expect(isReadOnlyShare()).toBe(false);
		share('operator');
		expect(isReadOnlyShare()).toBe(false);
	});

	it('is true for a Reviewer or Guest share, which cannot write files', () => {
		share('guest');
		expect(isReadOnlyShare()).toBe(true);
		share('reviewer');
		expect(isReadOnlyShare()).toBe(true);
	});

	it('is true for an Operator while the owner’s access is ended', () => {
		share('operator');
		setShareMode({ ...currentShare()!, readOnly: true });
		expect(isReadOnlyShare()).toBe(true);
	});
});

describe('share mode', () => {
	it('adds X-Ikenga-Share to every RPC only while a share is open', async () => {
		const t = new WebRemoteTransport();
		await t.invoke('project_list');
		expect(
			(fetchMock.mock.calls[0]![1]!.headers as Record<string, string>)['X-Ikenga-Share']
		).toBeUndefined();
		setShareMode({
			projectKey: KEY,
			projectId: 'royalti-co',
			projectName: 'royalti-co',
			ownerUsername: 'ada',
			role: 'reviewer',
			scope: 'project',
		});
		await t.invoke('project_list');
		expect((fetchMock.mock.calls[1]![1]!.headers as Record<string, string>)['X-Ikenga-Share']).toBe(
			KEY
		);
		expect(shareQueryParam()).toBe(`share=${encodeURIComponent(KEY)}`);
	});

	it('omits the share header when a call asks to run outside the share', async () => {
		setShareMode({
			projectKey: KEY,
			projectId: 'royalti-co',
			projectName: 'royalti-co',
			ownerUsername: 'ada',
			role: 'reviewer',
			scope: 'project',
		});
		const t = new WebRemoteTransport();
		await t.invoke('project_list', { includeArchived: true }, { outsideShare: true });
		expect(
			(fetchMock.mock.calls[0]![1]!.headers as Record<string, string>)['X-Ikenga-Share']
		).toBeUndefined();
		await t.invoke('project_list');
		expect((fetchMock.mock.calls[1]![1]!.headers as Record<string, string>)['X-Ikenga-Share']).toBe(
			KEY
		);
	});

	it('survives a reload in the same tab (sessionStorage)', async () => {
		setShareMode({
			projectKey: KEY,
			projectId: 'royalti-co',
			projectName: 'royalti-co',
			ownerUsername: null,
			role: 'guest',
			scope: 'artifact',
			artifactPath: 'plans/board.html',
		});
		__resetShareModeForTests();
		expect(currentShare()?.role).toBe('guest');
	});
});
