import { beforeEach, describe, expect, it } from 'vitest';
import { __resetCooldowns } from './confirm-cooldown';
import { confirmPkgSend } from './pkg-send-confirm';

const base = {
	pkgId: 'com.test.a',
	pkgName: 'Test',
	prompt: 'hi',
	targets: [{ sessionId: 't1', ptyId: 'p1', title: 'T', foreground: 'claude' }],
	blockedAgent: null,
	canSend: true,
};

beforeEach(() => __resetCooldowns());

describe('confirmPkgSend re-entrancy', () => {
	it('refuses a second request while one is still open', async () => {
		// First opens the dialog and stays pending (no UI to answer it here).
		void confirmPkgSend({ ...base });
		// A second request, arriving before the first is answered, is not queued
		// or answered — it resolves cancel at once, so nothing can be sent behind
		// the person's back between the confirmation and the typing.
		await expect(confirmPkgSend({ ...base })).resolves.toEqual({ action: 'cancel' });
	});
});
