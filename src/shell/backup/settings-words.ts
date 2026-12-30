// What a restore changes in the settings, in the words the Settings pages use.

import type { SettingsChange } from '@/lib/tauri-cmd';
import { SETTINGS_SECTIONS } from '@/shell/settings/nav';

const NAMES: Record<string, string> = {
	...Object.fromEntries(
		SETTINGS_SECTIONS.flatMap((s) => s.fields).flatMap((f) => (f.field ? [[f.field, f.label]] : []))
	),
	// These are changed where they are used, or under another name there.
	'engines.claudeTerminalMode': 'Mode of Claude terminals that ask',
	'workspace.userName': 'Your name',
	'workspace.claudeBrowserMode': 'How Ngwa lists what Claude has',
	'workspace.claudeWatchEnabled': 'Notice new Claude sessions',
	'workspace.sidebarCollapsed': 'Sidebar hidden',
	'workspace.explorerSections': 'Sections of the sidebar',
	'workspace.artifact.folderOverrides': 'Folders with artifact settings of their own',
	'workspace.artifact.artifactSinkOverrides': 'Artifacts whose text goes elsewhere',
	'workspace.artifact.showResolved': 'Folders that show resolved comments',
	'workspace.notifications.mutedKinds': 'Muted notices',
	'workspace.dailyAddress': 'The day’s greeting',
};

const MODE_WORDS = {
	default: 'Ask first',
	acceptEdits: 'Accept edits',
	auto: 'Auto',
	plan: 'Plan only',
	bypassPermissions: 'Skip all permissions',
};

/** Modes that ask about less than the one before them. */
const LOOSER = ['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'];

const VALUES: Record<string, Record<string, string>> = {
	'engines.claudeTerminalsAsk': { true: 'Asks', false: 'Skip all permissions' },
	'engines.claudeTerminalMode': { ...MODE_WORDS, null: 'As Claude is set up' },
	'engines.claudeConversationMode': MODE_WORDS,
	'engines.claudeEffort': {
		null: 'The model’s own',
		low: 'Low',
		medium: 'Medium',
		high: 'High',
		xhigh: 'Extra high',
		max: 'Max',
	},
	'appearance.theme': { A: 'Dusk Wood', B: 'Kola Daylight', C: 'Bronze Shrine' },
	'appearance.mode': { dark: 'Dark', light: 'Light', system: 'Match this computer' },
	'engines.agentEnvironment': { native: 'Windows', wsl: 'WSL' },
	'workspace.artifact.defaultSink': { auto: 'Automatic' },
	'workspace.artifact.stackMode': { collapsed: 'Start closed', expanded: 'Start open' },
	'workspace.artifact.terminalHandoff': { ask: 'Ask me', attach: 'Moves', keep: 'Stays' },
	'workspace.notifications.mutedKinds': {
		run_failed: 'a run failed',
		run_finished: 'a run finished',
		system: 'something needs fixing',
		invite: 'invites',
		update: 'updates',
	},
};

export function settingName(field: string): string {
	return NAMES[field] ?? field;
}

const count = (n: number) => (n === 0 ? 'None' : String(n));

/** A shell someone added, with the program it starts: that is what has to be judged. */
function shellWords(shell: unknown): string {
	const { label, id, cmd } = (shell ?? {}) as { label?: string; id?: string; cmd?: string[] };
	const program = Array.isArray(cmd) ? cmd.join(' ') : '';
	return program ? `${label ?? id} (${program})` : `${label ?? id}`;
}

export function settingValue(field: string, value: unknown): string {
	const words = VALUES[field];
	if (field === 'engines.customShellProfiles') {
		return Array.isArray(value) && value.length > 0 ? value.map(shellWords).join(', ') : 'None';
	}
	if (Array.isArray(value)) {
		return value.length === 0
			? 'None'
			: value.map((v) => words?.[String(v)] ?? String(v)).join(', ');
	}
	if (value !== null && typeof value === 'object') return count(Object.keys(value).length);
	if (words?.[String(value)]) return words[String(value)];
	if (typeof value === 'boolean') return value ? 'On' : 'Off';
	if (value === null || value === undefined || value === '') {
		return field === 'workspace.userName' ? 'None' : 'Chosen by Ikenga';
	}
	const text = String(value);
	return field.startsWith('appearance.') || field.startsWith('workspace.')
		? text.charAt(0).toUpperCase() + text.slice(1)
		: text;
}

/** `Dark → Light`. */
export function changeWords({ field, from, to }: SettingsChange): string {
	if (field === 'workspace.explorerSections') return 'Their order and which are open';
	return `${settingValue(field, from)} → ${settingValue(field, to)}`;
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const added = (from: unknown, to: unknown) => {
	const had = new Set(list(from).map((v) => JSON.stringify(v)));
	return list(to).some((v) => !had.has(JSON.stringify(v)));
};

/** Whether Ikenga asks, tells or waits less after it, or starts something it didn't. */
export function isLessCareful({ field, from, to }: SettingsChange): boolean {
	switch (field) {
		case 'engines.claudeTerminalsAsk':
		case 'about.updates.autoCheck':
			return to === false;
		case 'engines.claudeConversationMode':
		case 'engines.claudeTerminalMode':
			// Unset counts as asking first: what Claude's own settings say isn't known here.
			return LOOSER.indexOf(String(to ?? 'default')) > LOOSER.indexOf(String(from ?? 'default'));
		case 'engines.resumeTerminals':
		case 'about.updates.autoInstallApp':
		case 'about.updates.autoInstallPkgs':
			return to === true;
		case 'workspace.notifications.mutedKinds':
		case 'engines.customShellProfiles':
			return added(from, to);
		default:
			return false;
	}
}
