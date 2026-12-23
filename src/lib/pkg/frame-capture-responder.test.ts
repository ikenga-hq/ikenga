// The child half of the package-pane screenshot path: a package frame answers
// the host's `capture` request by rendering itself. Opaque origin means the
// host can't walk in, so if this responder is wrong the pane is blank in a
// screenshot — exactly the regression it exists to prevent.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	IKENGA_BRIDGE_VERSION,
	IKENGA_HOST_MSG,
	wrapHostMessage,
} from '../artifact/bridge-messages';

const PNG = 'iVBORw0KGgoAAAANSUhEUg==';

const domToPng = vi.fn(async (_el?: unknown) => `data:image/png;base64,${PNG}`);
vi.mock('modern-screenshot', () => ({ domToPng: (el: unknown) => domToPng(el) }));

// Import after the mock is registered.
// eslint-disable-next-line import/first
import { mountFrameCaptureResponder } from './frame-capture-responder';

let fakeParent: { postMessage: ReturnType<typeof vi.fn> };

beforeAll(() => {
	// jsdom never loads an <img>, so decode() would reject and naturalWidth is 0.
	HTMLImageElement.prototype.decode = () => Promise.resolve();
	Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', {
		configurable: true,
		get() {
			return 42;
		},
	});
	Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', {
		configurable: true,
		get() {
			return 24;
		},
	});
	fakeParent = { postMessage: vi.fn() };
	Object.defineProperty(window, 'parent', { value: fakeParent, configurable: true });
	// Mount once; a second mount is a no-op (idempotency guard), so the listener
	// does not accumulate across tests.
	mountFrameCaptureResponder();
	mountFrameCaptureResponder();
});

beforeEach(() => {
	fakeParent.postMessage.mockClear();
	domToPng.mockClear();
	domToPng.mockImplementation(async () => `data:image/png;base64,${PNG}`);
});

afterEach(() => {
	document.body.innerHTML = '';
});

/** Dispatch a host capture request, as if posted by the embedding shell. */
function sendCapture(requestId: string, selector: string, source: unknown = window.parent) {
	window.dispatchEvent(
		new MessageEvent('message', {
			data: wrapHostMessage({ kind: 'capture', requestId, selector }),
			source: source as never,
		})
	);
}

function lastReply() {
	const calls = fakeParent.postMessage.mock.calls;
	return calls.length
		? (calls[calls.length - 1][0] as { data: Record<string, unknown> }).data
		: null;
}

describe('package frame capture responder', () => {
	it('renders the requested element and replies capture-result', async () => {
		sendCapture('r1', 'html');
		await vi.waitFor(() => expect(fakeParent.postMessage).toHaveBeenCalled());
		expect(domToPng).toHaveBeenCalledTimes(1);
		expect(lastReply()).toMatchObject({
			kind: 'capture-result',
			requestId: 'r1',
			base64: PNG,
			width: 42,
			height: 24,
		});
	});

	it('replies with an error (not silence) when the selector does not resolve', async () => {
		// `querySelector` throwing or returning null both land here.
		sendCapture('r2', 'does-not-exist-el');
		await vi.waitFor(() => expect(fakeParent.postMessage).toHaveBeenCalled());
		const reply = lastReply();
		expect(reply).toMatchObject({ kind: 'capture-result', requestId: 'r2', base64: '' });
		expect(String(reply?.error)).toContain('does-not-exist-el');
		expect(domToPng).not.toHaveBeenCalled();
	});

	it('reports a render failure as an error result rather than hanging', async () => {
		domToPng.mockImplementation(async () => {
			throw new Error('taint');
		});
		sendCapture('r3', 'html');
		await vi.waitFor(() => expect(fakeParent.postMessage).toHaveBeenCalled());
		const reply = lastReply();
		expect(reply).toMatchObject({ kind: 'capture-result', requestId: 'r3', base64: '' });
		expect(String(reply?.error)).toContain('taint');
	});

	it('ignores messages that are not the versioned Ikenga host envelope', async () => {
		window.dispatchEvent(
			new MessageEvent('message', { data: { kind: 'capture' }, source: window.parent as never })
		);
		window.dispatchEvent(
			new MessageEvent('message', {
				data: {
					[IKENGA_HOST_MSG]: true,
					v: IKENGA_BRIDGE_VERSION + 1,
					data: { kind: 'capture', requestId: 'x', selector: 'html' },
				},
				source: window.parent as never,
			})
		);
		await new Promise((r) => setTimeout(r, 10));
		expect(fakeParent.postMessage).not.toHaveBeenCalled();
	});

	it('ignores a capture request from a window that is not the parent', async () => {
		sendCapture('r4', 'html', { not: 'the parent' });
		await new Promise((r) => setTimeout(r, 10));
		expect(fakeParent.postMessage).not.toHaveBeenCalled();
	});
});
