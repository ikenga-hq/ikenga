// The Automations page: what a press does, what it says when that fails, and
// a form that never loses words or lands on the wrong automation.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	remote: false,
	list: vi.fn(),
	runNow: vi.fn(),
	setEnabled: vi.fn(),
	upsert: vi.fn(),
	remove: vi.fn(),
	tail: vi.fn(),
	confirm: vi.fn(),
	access: vi.fn(),
}));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	isRemoteWebSession: () => h.remote,
	pkgKernelStatus: async () => ({ installed: [], registries: {}, api_version: 5 }),
	agentOpsListJobs: h.list,
	agentOpsRunNow: h.runNow,
	agentOpsSetEnabled: h.setEnabled,
	agentOpsUpsertJob: h.upsert,
	agentOpsDeleteJob: h.remove,
	agentOpsTailRun: h.tail,
}));
vi.mock('@/lib/transport/dialog-shim', () => ({ confirm: h.confirm }));
vi.mock('@/lib/access/client', async (orig) => ({
	...(await orig<typeof import('@/lib/access/client')>()),
	accessStatus: h.access,
}));

import { AutomationsView } from './automations-view';

const NOW = Date.now();
const job = (id: string, more: Record<string, unknown> = {}) => ({
	id,
	label: `Job ${id}`,
	schedule: '0 2 * * *',
	schedule_dialect: '5f',
	timezone: 'UTC',
	enabled: true,
	command: 'sync',
	mode: 'script',
	model: null,
	agent: null,
	_disabledReason: null,
	state: { lastStatus: 'ok', lastRunAtMs: NOW - 60_000, nextRunAtMs: null, lastDurationMs: 900 },
	...more,
});
const FAILED = job('sync', { state: { lastStatus: 'error', lastRunAtMs: NOW - 60_000 } });
const jobs = (list: unknown[], up = true) =>
	h.list.mockResolvedValue({ ok: true, daemon_up: up, daemon_pid: 1, jobs: list });
function mount() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<AutomationsView />
		</QueryClientProvider>
	);
}
const row = (id: string) =>
	within(document.querySelector<HTMLElement>(`[data-row="agent-ops:${id}"]`)!);
const panel = () => within(screen.getByRole('complementary', { name: 'Details' }));
const user = userEvent.setup();
const field = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name });

beforeEach(() => {
	localStorage.clear();
	h.remote = false;
	for (const f of Object.values(h)) if (typeof f === 'function') f.mockReset();
	for (const f of [h.runNow, h.setEnabled, h.upsert, h.remove]) f.mockResolvedValue({ ok: true });
	h.tail.mockResolvedValue({ ok: true, chunk: '', eof: true, nextOffset: 0, mode: null });
	jobs([FAILED]);
});
afterEach(cleanup);

describe('Run now', () => {
	it.each([
		[
			new Error("Command 'agent_ops_run_now' not implemented in headless daemon"),
			/Not available on this server yet/,
		],
		[{ ok: false, code: 'E_BUSY', error: 'already running' }, /already running/],
	])('says why it didn’t start', async (answer, words) => {
		if (answer instanceof Error) h.runNow.mockRejectedValue(answer);
		else h.runNow.mockResolvedValue(answer);
		mount();
		await screen.findByText('Job sync');
		await user.click(row('sync').getByRole('button', { name: 'Run Job sync now' }));
		expect((await row('sync').findByRole('alert')).textContent).toMatch(words);
	});

	it('with the scheduler stopped it says so and doesn’t pretend', async () => {
		jobs([FAILED], false);
		mount();
		expect(await screen.findByText('Automations are stopped')).toBeTruthy();
		const run = row('sync').getByRole('button', { name: 'Run Job sync now' });
		expect(run.getAttribute('aria-disabled')).toBe('true');
		await user.click(run);
		expect(h.runNow).not.toHaveBeenCalled();
	});
});

it('a file that can’t be read is not "Nothing scheduled"', async () => {
	h.list.mockResolvedValue({ ok: false, code: 'io_error', error: 'parse config: bad' });
	mount();
	expect(await screen.findByText('Couldn’t read your schedules')).toBeTruthy();
	expect(screen.queryByText('Nothing scheduled')).toBeNull();
	jobs([]);
	await user.click(screen.getByRole('button', { name: 'Try again' }));
	expect(await screen.findByText('Nothing scheduled')).toBeTruthy();
});

it('shows the end of a long log, read piece by piece', async () => {
	h.tail
		.mockResolvedValueOnce({
			ok: true,
			chunk: 'line 1\n',
			eof: false,
			nextOffset: 7,
			mode: 'script',
		})
		.mockResolvedValueOnce({
			ok: true,
			chunk: '429 from registry\n',
			eof: true,
			nextOffset: 25,
			mode: 'script',
		});
	mount();
	await user.click(await screen.findByText('Job sync'));
	expect(await panel().findByText(/429 from registry/)).toBeTruthy();
	expect(h.tail).toHaveBeenLastCalledWith('sync', 7);
});

it('deleting asks first', async () => {
	h.confirm.mockResolvedValue(false);
	mount();
	await user.click(await screen.findByText('Job sync'));
	const askDelete = async () => {
		await user.click(panel().getByRole('button', { name: 'More for Job sync' }));
		await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
	};
	await askDelete();
	expect(h.remove).not.toHaveBeenCalled();
	h.confirm.mockResolvedValue(true);
	await askDelete();
	await waitFor(() => expect(h.remove).toHaveBeenCalledWith('sync'));
});

describe('the form', () => {
	const edit = async () => {
		await user.click(await screen.findByText('Job sync'));
		await user.click(panel().getByRole('button', { name: 'Edit' }));
	};

	it('Edit opens with the automation in it and saves onto the same one', async () => {
		jobs([job('sync', { enabled: false, model: 'opus', mode: 'agent' })]);
		mount();
		await edit();
		expect(field('Name').value).toBe('Job sync');
		expect(field('When').value).toBe('0 2 * * *');
		expect(field('Model').value).toBe('opus');
		await user.clear(field('Name'));
		await user.type(field('Name'), 'Catalogue');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(h.upsert).toHaveBeenCalledWith(
			expect.objectContaining({
				id: 'sync',
				label: 'Catalogue',
				enabled: false,
				model: 'opus',
				timezone: 'UTC',
			})
		);
	});

	it('one that changed meanwhile isn’t written over unseen', async () => {
		mount();
		await edit();
		await user.type(field('Name'), '!');
		jobs([job('sync', { command: 'sync --all' })]);
		await user.click(screen.getByRole('button', { name: 'Save' }));
		expect(await screen.findByText('This automation changed while you were editing')).toBeTruthy();
		expect(within(screen.getByRole('dialog')).getByText('sync --all')).toBeTruthy();
		expect(h.upsert).not.toHaveBeenCalled();
		await user.click(screen.getByRole('button', { name: 'Keep mine' }));
		await waitFor(() => expect(h.upsert).toHaveBeenCalledTimes(1));
	});

	it('a new one with a taken name doesn’t replace the other', async () => {
		mount();
		await screen.findByText('Job sync');
		await user.click(screen.getByRole('button', { name: 'New automation' }));
		await user.type(field('Name'), 'Sync');
		await user.type(field('Instruction'), 'do it');
		await user.click(screen.getByRole('button', { name: 'Make it' }));
		expect(
			await screen.findByText(/There is already an automation called “Job sync”/)
		).toBeTruthy();
		expect(h.upsert).not.toHaveBeenCalled();
	});

	it('keeps what was typed when saving fails and the dialog is closed', async () => {
		h.upsert.mockResolvedValue({ ok: false, code: 'io_error', error: 'disk is full' });
		mount();
		await screen.findByText('Job sync');
		await user.click(screen.getByRole('button', { name: 'New automation' }));
		await user.type(field('Name'), 'Digest');
		await user.type(field('Instruction'), 'write the digest');
		await user.click(screen.getByRole('button', { name: 'Make it' }));
		expect(await screen.findByText('Not saved. disk is full')).toBeTruthy();
		await user.keyboard('{Escape}');
		await user.click(screen.getByRole('button', { name: 'New automation' }));
		expect(field('Instruction').value).toBe('write the digest');
		expect(screen.getByText('This is what you typed last time')).toBeTruthy();
	});

	it('won’t save a schedule or timezone that can’t be one', async () => {
		mount();
		await edit();
		const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
		await user.clear(field('When'));
		await user.type(field('When'), 'every day');
		expect(save().disabled).toBe(true);
		await user.clear(field('When'));
		await user.type(field('When'), '0 3 * * *');
		expect(save().disabled).toBe(false);
		await user.clear(field('Timezone'));
		await user.type(field('Timezone'), 'Lagos');
		expect(save().disabled).toBe(true);
	});
});

it('a viewer who may only look gets reasons, not buttons that fail', async () => {
	h.remote = true;
	h.access.mockResolvedValue({
		caps: ['sessions'],
		credential: { via: 'device', tier: 'view' },
		share: null,
	});
	mount();
	await screen.findByText('Job sync');
	const run = () => row('sync').getByRole('button', { name: 'Run Job sync now' });
	await waitFor(() => expect(run().getAttribute('aria-disabled')).toBe('true'));
	expect(run().title).toContain('Needs dispatch');
	await user.click(run());
	await user.click(screen.getByRole('button', { name: 'New automation' }));
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(h.runNow).not.toHaveBeenCalled();
	await user.click(screen.getByText('Job sync'));
	expect(panel().queryByRole('button', { name: 'More for Job sync' })).toBeNull();
	expect(panel().getByRole('button', { name: 'Edit' }).getAttribute('aria-disabled')).toBe('true');
});
