import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountArtifactBridge } from './bridge';

const html = document.documentElement;

beforeEach(() => {
	vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {} }));
});

afterEach(() => {
	vi.unstubAllGlobals();
	document.head.innerHTML = '';
	for (const a of ['class', 'data-mode', 'data-theme', 'data-density']) html.removeAttribute(a);
	for (const k of Object.keys(window))
		if (k.startsWith('__ikenga')) Reflect.deleteProperty(window, k);
});

it('leaves the <html> of a page that is not made for Ikenga alone', () => {
	mountArtifactBridge();
	expect(html.getAttributeNames()).toEqual([]);
});

it('gives a page made for Ikenga the looks of the app', () => {
	document.head.innerHTML = '<style id="ikenga-tokens"></style>';
	mountArtifactBridge();
	expect(html.getAttribute('data-mode')).toBe('dark');
	expect(html.classList.contains('dark')).toBe(true);
});
