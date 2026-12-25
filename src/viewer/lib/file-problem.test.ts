import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ share: null as unknown }));
vi.mock('@/lib/transport', async (o) => ({ ...(await o<object>()), currentShare: () => h.share }));

import { problemOf } from './file-problem';

afterEach(() => {
	h.share = null;
});

// As `shared/fs.rs` writes them, with the system's own words in any language.
it.each([
	['fs_read: preview_too_large: 222298112 > 26214400', { kind: 'too-large', size: 222298112 }],
	['fs_read: file_online_only: 1200', { kind: 'online-only', size: 1200 }],
	['read failed: file_in_use: Der Prozess … (os error 32)', { kind: 'in-use' }],
	['read failed: file_denied: Permission denied (os error 13)', { kind: 'denied' }],
	['read failed: cloud_away: … (os error 362)', { kind: 'cloud-away' }],
	['drive_away: Z:\\: path does not exist: Z:\\a.pdf', { kind: 'drive-away', drive: 'Z:\\' }],
	[
		'This is a link to another computer (`\\\\nas\\work\\a.pdf`). Ikenga doesn’t follow it. To work there, add that folder as a project.',
		{ kind: 'link-away', to: '\\\\nas\\work\\a.pdf' },
	],
	['read failed: drive_away: … (os error 53)', { kind: 'drive-away', drive: undefined }],
	['read failed: No such file or directory (os error 2)', { kind: 'gone' }],
	['path does not exist: /w/a.pdf', { kind: 'gone' }],
	['not_found: no such file or folder in this share', { kind: 'gone' }],
	['TypeError: Failed to fetch', { kind: 'no-answer' }],
	['something new', { kind: 'other' }],
])('%s', (said, is) => {
	expect(problemOf(new Error(said))).toMatchObject(is);
	expect(problemOf(said)).toMatchObject(is);
});

it('keeps what the system said, and in a shared project without the owner’s folders', () => {
	const said = 'read failed: odd: /home/ada/shop/a b/x.pdf, C:\\Users\\Ada\\x.pdf (os error 5)';
	expect(problemOf(said).detail).toBe(said);
	h.share = { scope: 'project' };
	const told = problemOf(said).detail ?? '';
	expect(told).toMatch(/^read failed: odd: .*\(os error 5\)$/);
	expect(told).not.toMatch(/ada|shop|users/i);
	for (const away of [
		'drive_away: \\\\nas\\files\\: path does not exist: \\\\nas\\files\\a.pdf',
		'drive_away: /Volumes/Ada/: path does not exist: /Volumes/Ada/a.pdf',
	]) {
		const p = problemOf(away);
		expect(p.kind).toBe('drive-away');
		expect(JSON.stringify(p)).not.toMatch(/nas|files|volumes|ada/i);
	}
});
