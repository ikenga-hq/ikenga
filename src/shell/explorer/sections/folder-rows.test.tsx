import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ListRow } from '@/components/ui/list-row';
import { useFilesStore } from '@/lib/shell/files-store';
import type { FileEntry } from '@/lib/tauri-cmd';
import { useReach } from '@/lib/transport/out-of-reach';
import { FolderPending, FolderRows } from './folder-rows';

const file = (n: number): FileEntry => ({
	name: `f${n}`,
	path: `/w/f${n}`,
	isDir: false,
	size: 0,
	modifiedMs: 0,
});
const files = (n: number) => Array.from({ length: n }, (_, i) => file(i));
const show = (entries: FileEntry[]) =>
	render(
		<FolderRows
			folder="/w"
			entries={entries}
			indent={0}
			row={(e) => (
				<div key={e.path}>
					<ListRow title={e.path}>{e.name}</ListRow>
				</div>
			)}
		/>
	);
const drawn = () => document.querySelectorAll('[title^="/w/"]').length;

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	useFilesStore.setState({ selectedPath: null });
	useReach.setState({ since: null });
});

it('500 are drawn at once, one more isn’t', () => {
	show(files(500));
	expect(drawn()).toBe(500);
	expect(screen.queryByText(/more/)).toBeNull();
	cleanup();
	show(files(501));
	expect(drawn()).toBe(500);
	expect(screen.getByRole('button', { name: /Show 1 more/ }).textContent).toContain('500 of 501');
	// Hundreds of rows can pass 5 s on a busy machine.
}, 15_000);

it('more add up, and the keyboard goes on at the first new one', async () => {
	show(files(1_200));
	screen.getByRole('button', { name: /Show 500 more/ }).focus();
	await userEvent.keyboard('{Enter}');
	expect(drawn()).toBe(1_000);
	expect(document.activeElement).toBe(screen.getByTitle('/w/f500'));
	await userEvent.click(screen.getByRole('button', { name: /Show 200 more/ }));
	expect(drawn()).toBe(1_200);
	expect(document.activeElement).toBe(screen.getByTitle('/w/f1000'));
	expect(screen.queryByText(/more/)).toBeNull();
}, 15_000);

it('the open one is shown wherever it is, and the folder it is in', () => {
	const dir = { ...file(700), isDir: true };
	const all = files(1_000);
	all[700] = dir;
	show(all);
	act(() => useFilesStore.setState({ selectedPath: '/w/f900' }));
	expect(screen.getByTitle('/w/f900')).toBeTruthy();
	act(() => useFilesStore.setState({ selectedPath: '/w/f700/deep/x.ts' }));
	expect(screen.getByTitle('/w/f700')).toBeTruthy();
	expect(drawn()).toBe(501);
});

it('says why a folder isn’t there yet', () => {
	vi.useFakeTimers();
	const { rerender } = render(<FolderPending indent={0} />);
	const said = () => screen.getByRole('status').textContent;
	expect(said()).toBe('Reading…');
	act(() => void vi.advanceTimersByTime(2_000));
	expect(said()).toBe('Still reading. The folder is large, or its drive is slow.');
	act(() => useReach.setState({ since: 1 }));
	rerender(<FolderPending indent={0} />);
	expect(said()).toBe('Can’t be read until the server is back.');
});
