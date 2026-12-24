import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
	downloadFile: vi.fn(async (_path: string) => {}),
}));

vi.mock('@/lib/transport', () => ({
	isBrowserHost: () => true,
}));
vi.mock('@/lib/transport/fs-download', () => ({
	downloadFile: host.downloadFile,
}));
vi.mock('@/lib/tauri-cmd', () => ({
	fsRead: vi.fn(async () => ({ bytes: [37, 80, 68, 70, 45], mime: 'application/pdf' })),
}));
vi.mock('react-pdf', () => ({
	pdfjs: { GlobalWorkerOptions: {} },
	Document: () => null,
	Page: () => null,
}));

import { markMatches, PdfView } from './pdf-view';

beforeEach(() => host.downloadFile.mockClear());
afterEach(cleanup);

describe('PdfView — download', () => {
	it('calls the shared download with the file path (the server streams the real bytes)', async () => {
		render(<PdfView path="/srv/home/deliverables/report.pdf" />);
		fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
		expect(host.downloadFile).toHaveBeenCalledTimes(1);
		expect(host.downloadFile).toHaveBeenCalledWith('/srv/home/deliverables/report.pdf');
	});
});

it('marks what is looked for, and the document’s text stays text', () => {
	expect(markMatches('Lagos, lagos & co', 'LAGOS')).toBe(
		'<mark>Lagos</mark>, <mark>lagos</mark> &amp; co'
	);
	expect(markMatches('a <img src="https://e.example/"> b', 'img')).toBe(
		'a &lt;<mark>img</mark> src=&quot;https://e.example/&quot;&gt; b'
	);
	expect(markMatches('<b>', '<b>')).toBe('<mark>&lt;b&gt;</mark>');
	expect(markMatches('a.b', '.')).toBe('a<mark>.</mark>b');
});
