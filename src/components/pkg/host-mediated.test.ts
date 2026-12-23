import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissToast, useToastStore } from '@/lib/toast';

const shims = vi.hoisted(() => ({
	openExternalUrl: vi.fn(async () => {}),
	saveBlobAs: vi.fn(),
}));

vi.mock('@/lib/transport/shims', () => ({
	isExternalUrl: (u: string) => /^(https?:|mailto:)/.test(u),
	openExternalUrl: shims.openExternalUrl,
	saveBlobAs: shims.saveBlobAs,
}));

import {
	__cleanDownloadName,
	__resetDownloadBudget,
	__resetOpenBudget,
	DOWNLOADS_PER_MINUTE,
	hostDownloadFile,
	hostOpenLink,
	OPENS_PER_MINUTE,
	type PkgLinkContext,
} from './host-mediated';

const ctx: PkgLinkContext = { pkgId: 'com.test.a', pkgName: 'Test App' };

beforeEach(() => {
	shims.openExternalUrl.mockClear();
	shims.saveBlobAs.mockClear();
	__resetDownloadBudget();
	__resetOpenBudget();
	while (useToastStore.getState().queue.length) dismissToast();
});

describe('hostOpenLink', () => {
	it('opens any web address on the first call — no confirmation', async () => {
		expect(await hostOpenLink('https://elsewhere.example/x', ctx)).toEqual({});
		expect(shims.openExternalUrl).toHaveBeenCalledWith('https://elsewhere.example/x');
	});

	it('refuses a non-web address and says so', async () => {
		expect(await hostOpenLink('/etc/passwd', ctx)).toEqual({ isError: true });
		expect(shims.openExternalUrl).not.toHaveBeenCalled();
		expect(useToastStore.getState().queue).toHaveLength(1);
	});

	it('refuses a user:pass@host address', async () => {
		expect(await hostOpenLink('https://bank.example@evil.example/x', ctx)).toEqual({
			isError: true,
		});
		expect(shims.openExternalUrl).not.toHaveBeenCalled();
	});

	it('stops a package opening a burst of links by itself', async () => {
		for (let i = 0; i < OPENS_PER_MINUTE; i += 1) {
			expect(await hostOpenLink(`https://example.com/${i}`, ctx)).toEqual({});
		}
		expect(await hostOpenLink('https://example.com/over', ctx)).toEqual({ isError: true });
		expect(shims.openExternalUrl.mock.calls.length).toBe(OPENS_PER_MINUTE);
	});
});

describe('hostDownloadFile', () => {
	it('saves embedded text', async () => {
		const res = await hostDownloadFile(
			[
				{
					type: 'resource',
					resource: { uri: 'file:///x/export.csv', mimeType: 'text/csv', text: 'a,b' },
				},
			],
			ctx
		);
		expect(res).toEqual({});
		expect(shims.saveBlobAs).toHaveBeenCalledOnce();
		expect((shims.saveBlobAs.mock.calls[0] as unknown[])[1]).toBe('export.csv');
	});

	it('saves an embedded base64 blob', async () => {
		const res = await hostDownloadFile(
			[
				{
					type: 'resource',
					resource: { uri: 'x/video.mp4', mimeType: 'video/mp4', blob: btoa('abc') },
				},
			],
			ctx
		);
		expect(res).toEqual({});
		const blob = (shims.saveBlobAs.mock.calls[0] as unknown[])[0] as Blob;
		expect(blob.size).toBe(3);
	});

	it('opens a linked resource through the same link path', async () => {
		const res = await hostDownloadFile(
			[{ type: 'resource_link', uri: 'https://elsewhere.example/f' }],
			ctx
		);
		expect(res).toEqual({});
		expect(shims.openExternalUrl).toHaveBeenCalledWith('https://elsewhere.example/f');
	});

	it('reports content it cannot save instead of dropping it', async () => {
		const res = await hostDownloadFile([{ type: 'resource_link', uri: 'file:///x' }], ctx);
		expect(res).toEqual({ isError: true });
		expect(useToastStore.getState().queue).toHaveLength(1);
	});

	it('reports an empty request', async () => {
		expect(await hostDownloadFile([], ctx)).toEqual({ isError: true });
	});

	it('shows a notice naming the package and the saved file', async () => {
		await hostDownloadFile(
			[{ type: 'resource', resource: { uri: 'report.csv', mimeType: 'text/csv', text: 'a' } }],
			ctx
		);
		const q = useToastStore.getState().queue;
		expect(q).toHaveLength(1);
		expect(q[0].label).toContain('Test App');
		expect(q[0].label).toContain('report.csv');
	});

	it('refuses once a package is over its per-minute download budget', async () => {
		const one = { type: 'resource', resource: { uri: 'f.txt', mimeType: 'text/plain', text: 'a' } };
		for (let i = 0; i < DOWNLOADS_PER_MINUTE; i += 1) {
			expect(await hostDownloadFile([one], ctx)).toEqual({});
		}
		const over = await hostDownloadFile([one], ctx);
		expect(over).toEqual({ isError: true });
		expect(shims.saveBlobAs.mock.calls.length).toBe(DOWNLOADS_PER_MINUTE);
	});
});

describe('cleanDownloadName', () => {
	it('keeps just the final segment, no path', () => {
		expect(__cleanDownloadName('a/b/c/photo.png', 'x')).toBe('photo.png');
		expect(__cleanDownloadName('x/video.mp4', 'x')).toBe('video.mp4');
	});
	it('strips bidi overrides that disguise the extension, keeping the real ending', () => {
		// "photo\u202Egnp.exe" renders as "photoexe.png" but is really .exe
		const disguised = 'photo\u202egnp.exe';
		const cleaned = __cleanDownloadName(disguised, 'x');
		expect(cleaned).not.toContain('\u202e');
		expect(cleaned.endsWith('.exe')).toBe(true);
	});
	it('drops a query/hash and leading dots, and falls back when empty', () => {
		expect(__cleanDownloadName('file.pdf?x=1#y', 'x')).toBe('file.pdf');
		expect(__cleanDownloadName('/', 'fallback')).toBe('fallback');
		expect(__cleanDownloadName('...', 'fallback')).toBe('fallback');
	});
});
