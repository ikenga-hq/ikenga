import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ read: vi.fn(), edit: vi.fn(), confirm: vi.fn() }));
vi.mock('@/lib/tauri-cmd', async (orig) => ({
	...(await orig<typeof import('@/lib/tauri-cmd')>()),
	claudePermissionRulesRead: h.read,
	claudePermissionRuleEdit: h.edit,
}));
vi.mock('@/lib/transport/dialog-shim', () => ({ confirm: h.confirm }));

import type { PermissionRuleFileView } from '@/lib/tauri-cmd';
import { PermissionRules, ruleMeans } from './permission-rules';

const file = (
	name: PermissionRuleFileView['file'],
	over: Partial<PermissionRuleFileView> = {}
): PermissionRuleFileView => ({
	file: name,
	path: `/${name}/settings.json`,
	exists: true,
	problem: null,
	allow: [],
	deny: [],
	...over,
});
const FILES = [
	file('user', { allow: ['WebFetch(domain:docs.stripe.com)'] }),
	file('shared', { allow: ['Bash(bun test:*)'], deny: ['Read(.env*)'] }),
	file('local', { allow: ['Edit(src/**)'] }),
];
const mount = () =>
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<PermissionRules />
		</QueryClientProvider>
	);
const section = (title: string) =>
	within(screen.getByRole('heading', { name: title }).closest('section')!);

beforeEach(() => {
	h.read.mockReset().mockResolvedValue({ files: FILES });
	h.edit.mockReset().mockResolvedValue({ files: FILES });
	h.confirm.mockReset().mockResolvedValue(true);
});
afterEach(cleanup);

describe('Claude Code’s rules', () => {
	it('says what each one means and whose file it is in', async () => {
		mount();
		await screen.findByText('Bash(bun test:*)');
		const text = section('Never asks').getByText('Bash(bun test:*)').closest('.flex')?.textContent;
		expect(text).toContain('Runs commands that start with bun test · Shared in the repo');
		expect(section('Never asks').getByText('Only you, in every project')).toBeTruthy();
		expect(section('Never asks').getByText('Only you, in this project')).toBeTruthy();
		expect(section('Always refused').getByText('Read(.env*)')).toBeTruthy();
	});

	it('removes your own rule at once, and one shared in the repo only after asking', async () => {
		mount();
		await userEvent.click(await screen.findByRole('button', { name: /Remove Edit\(src/ }));
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.edit).toHaveBeenLastCalledWith(
			expect.objectContaining({ file: 'local', list: 'allow', op: 'remove', rule: 'Edit(src/**)' })
		);

		h.confirm.mockResolvedValue(false);
		await userEvent.click(screen.getByRole('button', { name: /Remove… Read\(\.env/ }));
		expect(String(h.confirm.mock.calls[0]?.[0])).toMatch(
			/\/shared\/settings\.json, which is shared through the repo/
		);
		expect(h.edit).toHaveBeenCalledTimes(1);

		h.confirm.mockResolvedValue(true);
		await userEvent.click(screen.getByRole('button', { name: /Remove… Read\(\.env/ }));
		expect(h.edit).toHaveBeenLastCalledWith(
			expect.objectContaining({ file: 'shared', list: 'deny', op: 'remove' })
		);
	});

	it('adds a rule for this project and only you unless told otherwise', async () => {
		h.edit.mockResolvedValue({
			files: [FILES[0], FILES[1], file('local', { allow: ['Edit(src/**)', 'Bash(make:*)'] })],
		});
		mount();
		await userEvent.click(await screen.findByRole('button', { name: 'Add a rule to Never asks' }));
		await userEvent.type(screen.getByLabelText('Rule'), 'Bash(make:*){Enter}');
		await waitFor(() => expect(screen.queryByLabelText('Rule')).toBeNull());
		expect(h.edit).toHaveBeenCalledWith(
			expect.objectContaining({ file: 'local', op: 'add', rule: 'Bash(make:*)' })
		);
		expect(section('Never asks').getByText('Bash(make:*)')).toBeTruthy();
	});

	it('a refused change keeps what was typed and says why', async () => {
		h.edit.mockRejectedValue(new Error("That isn't a rule: start with a tool"));
		mount();
		await userEvent.click(await screen.findByRole('button', { name: 'Add a rule to Never asks' }));
		await userEvent.type(screen.getByLabelText('Rule'), 'ls -la{Enter}');
		expect((await screen.findByRole('alert')).textContent).toMatch(/isn't a rule/);
		expect(screen.getByLabelText<HTMLInputElement>('Rule').value).toBe('ls -la');
	});

	it('a file with a mistake is named with its line, and offers no changes', async () => {
		h.read.mockResolvedValue({
			files: [
				FILES[0],
				file('shared', { problem: { message: 'expected `,` or `]`', line: 5, column: 7 } }),
			],
		});
		mount();
		const alert = await screen.findByRole('alert');
		expect(alert.textContent).toMatch(
			/\/shared\/settings\.json.*Line 5: expected.*won’t change the file until it’s fixed/
		);
		expect(section('Always refused').getByText('None in the files that can be read')).toBeTruthy();
		await userEvent.click(screen.getByRole('button', { name: 'Add a rule to Always refused' }));
		const offered = [...screen.getByLabelText<HTMLSelectElement>('Who it’s for').options];
		expect(offered.map((o) => o.value)).toEqual(['user']);
	});

	it('a failed read is an error, not "no rules"', async () => {
		h.read.mockRejectedValue(new Error('no access'));
		mount();
		expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn’t read.*no access/);
		expect(screen.queryByText('No rules')).toBeNull();
	});
});

it.each([
	['Bash', 'Runs any command'],
	['Bash(bun run build)', 'Runs exactly this command'],
	['Bash(git push *)', 'Runs commands that start with git push'],
	['Edit(src/**)', 'Changes src/**'],
	['WebFetch(domain:docs.stripe.com)', 'Opens pages on docs.stripe.com'],
	['mcp__github__create_issue', 'Uses create_issue from github'],
	['mcp__github', 'Uses anything from github'],
	['Task(Explore)', null],
])('%s means: %s', (rule, means) => expect(ruleMeans(rule)).toBe(means));
