// Links and the system's trash, which only the desktop app on Linux can hand one to.

import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ mac: false, windows: false, remote: false }));
vi.mock('@/lib/platform', async (o) => ({
	...(await o<object>()),
	get isMac() {
		return h.mac;
	},
	get isWindows() {
		return h.windows;
	},
}));
vi.mock('@/lib/transport', async (o) => ({
	...(await o<object>()),
	isRemoteWebSession: () => h.remote,
}));

import { linkMenuDisabled, trashMightFollow, trashQuestion } from './file-ops';

afterEach(() => Object.assign(h, { mac: false, windows: false, remote: false }));

const link = { link: true };
const broken = { link: true, broken: true };

it.each([
	['Windows', { windows: true }, 'File Explorer'],
	['a Mac', { mac: true }, 'the Finder'],
])('on %s a link that works is not given to the trash, and says why', (_, on, where) => {
	Object.assign(h, on);
	expect(trashMightFollow(link)).toBe(true);
	expect(linkMenuDisabled(link)('delete')).toContain(`Delete the link in ${where}.`);
	expect(linkMenuDisabled(link)('rename')).toBeUndefined();
	// Nothing is there that it could take.
	expect(trashMightFollow(broken)).toBe(false);
	expect(trashMightFollow({})).toBe(false);
	// The server moves it itself, whatever this browser runs on.
	h.remote = true;
	expect(trashMightFollow(link)).toBe(false);
});

it('on Linux it is', () => {
	expect(trashMightFollow(link)).toBe(false);
});

it('the question speaks of the link', () => {
	expect(trashQuestion({ name: 'a', ...link })).toBe(
		'Move the link "a" to trash? What it leads to stays where it is.'
	);
	expect(trashQuestion({ name: 'a', ...broken })).toBe('Move the link "a" to trash?');
	expect(trashQuestion({ name: 'a' })).toBe('Move "a" to trash?');
});
