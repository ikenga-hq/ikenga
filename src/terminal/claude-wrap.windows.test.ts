import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/platform', async (orig) => ({
	...(await orig<typeof import('@/lib/platform')>()),
	isWindows: true,
}));

import { __setClaudeSettingsPathForTests } from './claude-settings';
import { buildClaudeWrappedCmd } from './claude-wrap';

afterEach(() => __setClaudeSettingsPathForTests(null));

it('gives a claude in WSL the settings that are for it, and one on Windows its own', () => {
	__setClaudeSettingsPathForTests('C:\\Users\\me\\app.ikenga');
	const wsl = buildClaudeWrappedCmd({ shellTarget: 'wsl', terminalId: 't1' }).at(-1) ?? '';
	expect(wsl).toContain("'/mnt/c/Users/me/app.ikenga/claude-hooks-t1.wsl.json'");
	// The usual one: Claude on Windows, and in WSL where it isn't there.
	const usual = buildClaudeWrappedCmd({ terminalId: 't1' }).at(-1) ?? '';
	expect(usual).toContain("& 'claude' '--dangerously-skip-permissions' '--settings' 'C:\\Users");
	expect(usual).toContain("app.ikenga/claude-hooks-t1.json'");
	expect(usual).toContain('/mnt/c/Users/me/app.ikenga/claude-hooks-t1.wsl.json');
});
