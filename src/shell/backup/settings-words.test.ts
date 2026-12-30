import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { changeWords, isLessCareful, settingName, settingValue } from './settings-words';

describe('settings in words', () => {
	it('has a name for every setting a restore can change', () => {
		const schema = readFileSync('src-tauri/src/server/shared/settings/schema.rs', 'utf8');
		const list = schema.slice(
			schema.indexOf('RESOLVED_DEFAULT_FIELDS'),
			schema.indexOf('SECTION_NAMES')
		);
		const fields = [...list.matchAll(/"([a-z]+\.[\w.]+)"/g)].map((m) => m[1]);
		expect(fields.length).toBeGreaterThan(25);
		for (const field of [...fields, 'workspace.explorerSections']) {
			expect(settingName(field), field).not.toBe(field);
		}
	});

	it('shows the program of a shell, since that is what would run', () => {
		const shells = [{ id: 'x', label: 'Tools', cmd: ['powershell', '-File', 'a.ps1'] }];
		const change = { field: 'engines.customShellProfiles', from: [], to: shells };
		expect(changeWords(change)).toBe('None → Tools (powershell -File a.ps1)');
		expect(isLessCareful(change)).toBe(true);
		expect(isLessCareful({ ...change, from: shells, to: [] })).toBe(false);
	});

	it('knows which way is the less careful one', () => {
		const muted = 'workspace.notifications.mutedKinds';
		for (const [field, from, to, less] of [
			['engines.claudeTerminalsAsk', true, false, true],
			['engines.claudeTerminalsAsk', false, true, false],
			['engines.claudeConversationMode', 'default', 'bypassPermissions', true],
			['engines.claudeConversationMode', 'auto', 'plan', false],
			['engines.claudeTerminalMode', null, 'auto', true],
			['engines.claudeTerminalMode', 'auto', null, false],
			['engines.resumeTerminals', false, true, true],
			['about.updates.autoCheck', true, false, true],
			['about.updates.autoInstallApp', false, true, true],
			[muted, ['update'], ['update', 'run_failed'], true],
			[muted, ['update'], [], false],
			['appearance.mode', 'dark', 'light', false],
		] as const) {
			expect(isLessCareful({ field, from, to }), `${field} ${String(to)}`).toBe(less);
		}
		expect(settingValue(muted, ['run_failed'])).toBe('a run failed');
		expect(settingValue('engines.defaultShellId', null)).toBe('Chosen by Ikenga');
	});
});
