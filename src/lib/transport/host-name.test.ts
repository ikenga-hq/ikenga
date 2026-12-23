import { afterEach, describe, expect, it } from 'vitest';

import { hostName, unreachable } from './host-name';

const w = window as unknown as Record<string, unknown>;
afterEach(() => {
	delete w.__TAURI_INTERNALS__;
});

describe('what the server is called', () => {
	it('is its address in a browser', () => {
		expect(hostName()).toBe('localhost');
		expect(unreachable()).toBe('Couldn’t reach localhost. It may be off, asleep or restarting.');
	});

	it('is never an address in the desktop app, and never asleep', () => {
		w.__TAURI_INTERNALS__ = {};
		expect(hostName()).toBe('this computer');
		expect(unreachable()).toBe('Ikenga didn’t answer. Try again.');
	});
});
