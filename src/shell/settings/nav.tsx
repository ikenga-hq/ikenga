// The settings pages: nineteen of them, in four sidebar groups. This list is
// the one source for the sidebar, the page headers and settings search, so a
// page or a setting that isn't here can't be found, and `anchor` ties every
// search result to a control on the page (`e2e/settings.spec.ts` opens each).

import {
	Bell,
	Bot,
	Database,
	FolderKanban,
	Grid3x3,
	Info,
	Keyboard,
	KeyRound,
	KeySquare,
	type LucideIcon,
	Palette,
	PanelsTopLeft,
	Plug,
	ScrollText,
	ShieldCheck,
	Smartphone,
	SquareTerminal,
	UserRound,
	Users,
	Wallet,
} from 'lucide-react';
import { type KeyboardEvent, useId } from 'react';

import { Input } from '@/components/ui/input';
import { cn } from '@/components/ui/utils';
import type { SettingsField } from '@/lib/settings/types';

export type SettingsSectionId =
	| 'profile'
	| 'appearance'
	| 'actions'
	| 'notifications'
	| 'engines'
	| 'ai-accounts'
	| 'spending'
	| 'permissions'
	| 'terminal'
	| 'services'
	| 'secrets'
	| 'access'
	| 'devices'
	| 'people'
	| 'projects'
	| 'layout'
	| 'audit'
	| 'storage'
	| 'about';

export type SettingsScopeId = 'personal' | 'project';

/** Where a page lives. Most are `/settings/<id>`. */
export type SettingsRoute = `/settings/${string}`;
/** A page inside another, that a search result can land on. */
export type SettingsFieldRoute = SettingsRoute;

export interface SettingsFieldMeta {
	/** Dotted schema path; `null` for a row that keeps nothing in the file. */
	field: SettingsField | null;
	label: string;
	help?: string;
	/** Other words people search for. Shown as "Also found as". */
	keywords?: string;
	/** Where a hit lands when it isn't the page's own address. */
	route?: SettingsFieldRoute;
	/** The `data-setting` of its control. Defaults to `field`. */
	anchor?: string;
	/** Only there on some computers; elsewhere search says so. */
	only?: 'windows' | 'browser' | 'desktop' | 'server';
}

export interface SettingsSectionMeta {
	id: SettingsSectionId;
	label: string;
	Icon: LucideIcon;
	description: string;
	route?: SettingsRoute;
	fields: SettingsFieldMeta[];
}

const row = (
	label: string,
	anchor: string,
	extra: Omit<SettingsFieldMeta, 'field' | 'label' | 'anchor'> = {}
): SettingsFieldMeta => ({ field: null, label, anchor, ...extra });

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
	{
		id: 'profile',
		label: 'Profile and app lock',
		Icon: UserRound,
		description: 'Your name here, and what keeps others off your screen.',
		fields: [
			row('Your name', 'profile', { keywords: 'profile display name user' }),
			row('App lock', 'app-lock', { keywords: 'pin passcode passphrase lock now idle away' }),
			row('If you forget the code', 'app-lock-forgotten', {
				keywords: 'forgotten app lock recover reset pin passphrase',
			}),
		],
	},
	{
		id: 'appearance',
		label: 'Appearance',
		Icon: Palette,
		description: 'How Ikenga looks. Changes show at once, in every pane.',
		fields: [
			{
				field: 'appearance.theme',
				label: 'Look',
				help: 'Dusk Wood, Kola Daylight or Bronze Shrine',
				keywords: 'theme colour color',
			},
			{
				field: 'appearance.mode',
				label: 'Dark or light',
				help: 'Or match this computer',
				keywords: 'mode theme night day system',
			},
			{
				field: 'appearance.density',
				label: 'Space between rows',
				help: 'Compact, comfortable or spacious',
				keywords: 'density size',
			},
			{
				field: 'appearance.tintStrength',
				label: 'Colour behind icons',
				help: 'Off, subtle or strong',
				keywords: 'tint strength',
			},
		],
	},
	{
		id: 'actions',
		label: 'Keys, menus and actions',
		Icon: Keyboard,
		description: 'What each key does, what menus hold, and the actions you add.',
		route: '/settings/actions/keys',
		fields: [
			row('Keys', 'keys', {
				keywords: 'shortcuts keybindings hotkeys conflicts',
				route: '/settings/actions/keys',
			}),
			row('Menus', 'menus', {
				keywords: 'right-click context menu',
				route: '/settings/actions/menus',
			}),
			row('Actions', 'actions', { keywords: 'commands', route: '/settings/actions/actions' }),
			row('Import actions', 'import', { route: '/settings/actions/import' }),
		],
	},
	{
		id: 'notifications',
		label: 'Notifications',
		Icon: Bell,
		description: 'What tells you, and where. Nothing here stops an agent from asking.',
		fields: [
			row('Notifications in Ikenga', 'in-app', {
				help: 'Choose what is listed under Needs you and Earlier today',
				keywords: 'mute quiet bell',
			}),
			row('On your phone and browsers', 'push', {
				help: 'Even when Ikenga is closed',
				keywords: 'push web push approvals runs invites updates test',
			}),
			row('Devices that get them', 'push-devices', { only: 'browser' }),
		],
	},
	{
		id: 'engines',
		label: 'Engines',
		Icon: Bot,
		description: 'The programs your agents run on. Ikenga finds the ones on this computer.',
		fields: [
			{
				field: 'engines.defaultEngineId',
				label: 'Engine for new sessions',
				keywords: 'default engine coding agent claude codex gemini',
			},
			{
				field: 'workspace.conversations',
				label: 'Talk to Claude in a conversation',
				help: 'Instead of a terminal, here and on your phone',
				keywords: 'conversations chat messages phone',
			},
			{
				field: 'engines.claudeModel',
				label: 'Claude’s model',
				help: 'For new conversations and Claude terminals',
				keywords: 'default model opus sonnet haiku fable start new sessions',
			},
			{
				field: 'engines.claudeEffort',
				label: 'Claude’s effort',
				help: 'How long it thinks',
				keywords: 'thinking reasoning low medium high max start',
			},
			{
				field: 'engines.claudeConversationMode',
				label: 'New conversations with Claude',
				help: 'Ask first, plan, auto, or skip all permissions',
				keywords: 'permissions skip dangerously approve allow ask yolo mode bypass start',
			},
			{
				field: 'engines.claudeTerminalsAsk',
				label: 'Claude terminals',
				help: 'Ask first, plan, auto, or skip all permissions',
				keywords: 'permissions skip dangerously approve allow ask yolo mode bypass terminal start',
			},
			row('Engines on this computer', 'engine-list', {
				help: 'Version, sign-in and where each one is',
				keywords: 'installed version path binary sign in auth',
			}),
			row('Agent files', 'agent-files', {
				help: 'Skills, agents, commands and hooks',
				keywords: 'claude config mcp',
			}),
		],
	},
	{
		id: 'ai-accounts',
		label: 'AI accounts',
		Icon: KeySquare,
		description: 'What your agents run on: keys shared with everyone, or your own sign-ins.',
		fields: [
			row('Shared keys', 'shared-key', {
				help: 'One Claude, OpenAI or OpenRouter key for everyone, with limits',
				keywords: 'api key share organization team console anthropic openai openrouter billing',
				only: 'server',
			}),
			row('Your own sign-ins', 'own-claude', {
				help: 'Your own Claude, Codex and OpenCode',
				keywords: 'claude codex opencode chatgpt login subscription account pro max',
			}),
			row('What your new work starts with', 'account-default', {
				help: 'The shared key, or your own sign-in',
				keywords: 'default account paid by',
				only: 'server',
			}),
		],
	},
	{
		id: 'spending',
		label: 'Spending',
		Icon: Wallet,
		description: 'What agents cost this month, and where they stop. The figures are estimates.',
		fields: [
			row('Spent this month', 'spending', {
				help: 'By person, agent and provider',
				keywords: 'spending cost costs money usage bill billing budget tokens price dollars',
			}),
			row('Default limits', 'spending-limits', {
				help: 'For each person and each agent',
				keywords: 'spending limit budget cap maximum stop monthly',
			}),
			row('Your own sign-in', 'own-sign-in', {
				help: 'What runs on your own plan would cost',
				keywords: 'spending subscription plan not counted private',
			}),
		],
	},
	{
		id: 'permissions',
		label: 'Permissions',
		Icon: ShieldCheck,
		description: 'What agents may do without asking, and where you answer when they ask.',
		fields: [
			row('Answer from Ikenga', 'answer-from-ikenga', {
				help: 'Allow or deny here, not only in the terminal',
				keywords: 'hold gate hook allow deny needs you requests pretooluse',
			}),
			row('Who may answer', 'who-may-answer', {
				help: 'Any paired device, or this one only',
				keywords: 'routing phone approve requests',
			}),
			row('Never asks', 'never-asks', {
				help: 'What agents may do without asking',
				keywords: 'allow rules permissions settings.json auto approve',
			}),
			row('Always refused', 'always-refused', {
				help: 'What agents may never do',
				keywords: 'deny block rules permissions settings.json secrets',
			}),
			row('Your last answers', 'answers', { keywords: 'allowed denied history' }),
		],
	},
	{
		id: 'terminal',
		label: 'Terminal',
		Icon: SquareTerminal,
		description: 'The shell new terminals use, and what happens to them when you close Ikenga.',
		fields: [
			{ field: 'engines.defaultShellId', label: 'Shell', keywords: 'default interactive bash zsh' },
			{
				field: 'engines.resumeTerminals',
				label: 'Open terminals again after a restart',
				keywords: 'resume restore reopen',
			},
			row('Show typing before the server answers', 'local-echo', {
				keywords: 'local echo latency slow connection',
				only: 'browser',
			}),
			{
				field: 'engines.agentEnvironment',
				label: 'Agents run in Windows or WSL',
				keywords: 'native linux execution target',
				only: 'windows',
			},
			{
				field: 'engines.agentWslDistro',
				label: 'WSL distribution',
				keywords: 'ubuntu linux',
				only: 'windows',
			},
			row('WSL network', 'wsl-health', {
				help: 'Its status, and how to fix it',
				keywords: 'health dns offline internet mirrored nat resolv.conf repair restart',
				only: 'windows',
			}),
			{
				field: 'engines.customShellProfiles',
				label: 'Shells you added',
				keywords: 'custom profiles',
			},
		],
	},
	{
		id: 'services',
		label: 'Services',
		Icon: Plug,
		description: 'Everything Ikenga can talk to, what uses it, and whether it’s set up.',
		fields: [
			row('Services', 'services', {
				help: 'Supabase, Resend, Listmonk, Twenty CRM and Stripe',
				keywords: 'connectors integrations api keys email newsletter crm payments database',
			}),
			row('Iyke tools', 'iyke-tools', {
				help: 'Lets agents drive this window',
				keywords: 'mcp server binary path cursor claude desktop',
			}),
			row('Your sending mailbox', 'mailbox', { keywords: 'smtp imap sender', only: 'server' }),
		],
	},
	{
		id: 'secrets',
		label: 'Secrets',
		Icon: KeyRound,
		description:
			'Keys and passwords, encrypted on this computer. Once saved, one is never shown again.',
		// Only names of controls. A secret's name or value is never indexed.
		fields: [
			row('Lock and unlock', 'vault-lock', { keywords: 'passphrase vault lock now unlock' }),
			row('Secrets for every project, one project or one package', 'secret-scope', {
				keywords: 'personal project scope',
			}),
			row('Add a secret', 'secret-scope', { keywords: 'api key password token vault' }),
		],
	},
	{
		id: 'access',
		label: 'Access',
		Icon: Grid3x3,
		description: 'What your agents and packages can use, and when they last did.',
		fields: [
			row('Services and AI accounts', 'access-services', {
				help: 'Which keys are saved, and what can use them',
				keywords: 'access keys tokens github claude openai openrouter',
			}),
			row('GitHub for your team', 'access-github', {
				help: 'Who can use it, and what asks first',
				keywords: 'github give access agents token key requests approve',
				only: 'server',
			}),
			row('Who can use what', 'access-grid', {
				help: 'Your agents and packages, against each service',
				keywords: 'access grid matrix permissions agents packages services',
			}),
			row('When keys were used', 'access-log', {
				keywords: 'key log history last used saved removed',
			}),
		],
	},
	{
		id: 'devices',
		label: 'Phone and other devices',
		Icon: Smartphone,
		description: 'Use Ikenga from another screen. Your work stays on this computer.',
		fields: [
			row('Paired devices', 'devices', { keywords: 'pair phone tablet remove' }),
			row('Remote access', 'remote-access', { keywords: 'tailnet tailscale address server' }),
		],
	},
	{
		id: 'people',
		label: 'People',
		Icon: Users,
		description: 'Who can work in this project, and what each of them may do.',
		route: '/settings/members',
		fields: [
			row('People on this project', 'members', {
				keywords: 'members share invite pending invites invitation remove shared with you',
				route: '/settings/members',
			}),
			row('Links to files', 'file-links', {
				help: 'Files anyone with a link can open',
				keywords: 'share public outside link passcode expire turn off revoke',
				route: '/settings/links',
			}),
			row('Roles', 'roles', {
				help: 'What each role may do',
				keywords: 'policies owner operator reviewer guest approval sensitive',
				route: '/settings/policies',
			}),
		],
	},
	{
		id: 'projects',
		label: 'Projects',
		Icon: FolderKanban,
		description: 'The folders you work in. Archiving hides one here and leaves its files alone.',
		fields: [
			row('Your projects', 'projects', { keywords: 'add folder archive bring back rename' }),
			{
				field: 'projects.extraRoots',
				label: 'Other folders agents may use',
				keywords: 'extra roots',
			},
		],
	},
	{
		id: 'layout',
		label: 'Layout',
		Icon: PanelsTopLeft,
		description: 'What sits in the rail and the Project sidebar, and where things open.',
		fields: [
			row('Pinned in the rail', 'pins', { keywords: 'activity bar pins sections icons' }),
			{
				field: 'workspace.explorerSections',
				label: 'In the Project sidebar',
				help: 'Show, hide and reorder its sections',
				keywords:
					'explorer sections files sessions artifacts to-dos scratchpads automations equipment ngwa views',
			},
			{
				field: 'workspace.artifact.defaultSink',
				label: 'Text sent from an artifact goes to',
				keywords: 'sink pin clipboard',
			},
			{
				field: 'workspace.artifact.stackMode',
				label: 'Artifacts with several versions',
				keywords: 'stack variants grid',
			},
			{
				field: 'workspace.artifact.terminalHandoff',
				label: 'When an agent finishes an artifact, its terminal',
				keywords: 'handoff attach keep',
			},
			row('Put the layout back', 'reset-layout', { keywords: 'reset restore default panes' }),
		],
	},
	{
		id: 'audit',
		label: 'Audit log',
		Icon: ScrollText,
		description: 'Who did what on this Ikenga. Ikenga never edits or deletes an entry.',
		fields: [
			row('Audit log', 'audit', { keywords: 'history log export who did what' }),
			row('What isn’t recorded', 'audit-gaps', {
				keywords: 'missing not recorded app lock history messages',
			}),
		],
	},
	{
		id: 'storage',
		label: 'Storage and backup',
		Icon: Database,
		description:
			'What Ikenga keeps on this computer: settings, packages, layout and lists. Your project files stay where they are.',
		fields: [
			row('Backups', 'backups', {
				help: 'Back up now, or restore',
				keywords: 'export import ikbak',
			}),
			row('Folders you can open', 'folders', { keywords: 'file roots allowlist' }),
			{
				field: 'storage.screenshotDirectory',
				label: 'Screenshots go to',
				keywords: 'screenshot folder directory',
			},
			row('Remove everything Ikenga saved here', 'clear-data', {
				keywords: 'clear local data reset',
			}),
		],
	},
	{
		id: 'about',
		label: 'Updates and about',
		Icon: Info,
		description: 'Which version you have, what’s new, and how updates arrive.',
		fields: [
			row('Version', 'version', { keywords: 'about check for updates build' }),
			{ field: 'about.updates.autoCheck', label: 'Look for updates', keywords: 'automatic check' },
			{
				field: 'about.updates.autoInstallPkgs',
				label: 'Update packages by itself',
				keywords: 'automatic install apps extensions',
			},
			{
				field: 'about.updates.autoInstallApp',
				label: 'Download Ikenga updates by itself',
				keywords: 'automatic install shell',
			},
			row('What’s new', 'changelog', { keywords: 'changelog release notes' }),
			{
				field: 'workspace.onboarding',
				label: 'Run first-time setup again',
				keywords: 'onboarding wizard consecration start over',
				anchor: 'first-run',
			},
		],
	},
];

export const SETTINGS_NAV_GROUPS: ReadonlyArray<{
	label: string;
	ids: readonly SettingsSectionId[];
}> = [
	{ label: 'You', ids: ['profile', 'appearance', 'actions', 'notifications'] },
	{ label: 'Agents', ids: ['engines', 'ai-accounts', 'spending', 'permissions', 'terminal'] },
	{ label: 'Connections', ids: ['services', 'secrets', 'access', 'devices', 'people'] },
	{ label: 'Ikenga', ids: ['projects', 'layout', 'audit', 'storage', 'about'] },
];

/** Addresses that belong to a page with another name. */
const SECTION_ALIASES: Readonly<Record<string, SettingsSectionId>> = {
	members: 'people',
	links: 'people',
	policies: 'people',
};

export function settingsSection(id: string | undefined): SettingsSectionMeta {
	const resolved =
		id !== undefined && Object.hasOwn(SECTION_ALIASES, id) ? SECTION_ALIASES[id] : id;
	return (
		SETTINGS_SECTIONS.find((section) => section.id === resolved) ??
		SETTINGS_SECTIONS.find((section) => section.id === 'appearance')!
	);
}

export function settingsRoute(id: SettingsSectionId): SettingsRoute {
	return settingsSection(id).route ?? `/settings/${id}`;
}

/** The `data-setting` a search result marks. */
export function fieldAnchor(meta: SettingsFieldMeta): string {
	return meta.anchor ?? meta.field ?? '';
}

export function settingsIykeLine(sectionId: string, scope: SettingsScopeId): string {
	return `iyke settings open ${sectionId}${scope === 'project' ? ' --scope project' : ''}`;
}

const FOCUS =
	'outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';

interface SettingsNavProps {
	activeId: SettingsSectionId;
	search: string;
	onSearchChange: (value: string) => void;
	/** Arrow keys, Enter and Escape, for the results list. */
	onSearchKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
	/** The highlighted result, for screen readers. */
	activeResultId?: string;
	resultsId?: string;
	onSelect: (id: SettingsSectionId) => void;
	className?: string;
}

export function SettingsNav({
	activeId,
	search,
	onSearchChange,
	onSearchKeyDown,
	activeResultId,
	resultsId,
	onSelect,
	className,
}: SettingsNavProps) {
	const uid = useId();
	const searching = search.trim().length > 0;
	return (
		<nav
			aria-label="Settings sections"
			className={cn(
				'flex h-full w-[232px] shrink-0 flex-col border-r border-border-soft bg-[var(--bg-sunken)]',
				className
			)}
		>
			<div className="p-3 pb-1">
				<Input
					type="search"
					role="combobox"
					value={search}
					onChange={(e) => onSearchChange(e.target.value)}
					onKeyDown={onSearchKeyDown}
					placeholder="Search settings"
					aria-label="Search settings"
					aria-expanded={searching}
					aria-controls={resultsId}
					aria-activedescendant={activeResultId}
					className="h-8 bg-background text-[13px] md:text-[13px]"
				/>
			</div>
			<div className="flex-1 overflow-y-auto px-2 py-2">
				{SETTINGS_NAV_GROUPS.map((group) => (
					<div key={group.label} className="mb-3">
						<h2
							id={`${uid}-${group.label}`}
							className="px-2 pb-1 text-xs font-medium text-muted-foreground"
						>
							{group.label}
						</h2>
						<ul aria-labelledby={`${uid}-${group.label}`}>
							{group.ids.map((id) => {
								const section = settingsSection(id);
								const Icon = section.Icon;
								const active = id === activeId && !searching;
								return (
									<li key={id}>
										<button
											type="button"
											aria-current={active ? 'page' : undefined}
											data-nav={id}
											onClick={() => onSelect(id)}
											className={cn(
												'mb-0.5 flex min-h-8 w-full items-center gap-2.5 rounded-[var(--radius-md)] px-2 py-1 text-left text-[13px] transition-colors motion-reduce:transition-none',
												FOCUS,
												active
													? 'bg-[var(--bg-raised)] font-medium text-foreground'
													: 'text-muted-foreground hover:bg-[var(--bg-raised)] hover:text-foreground'
											)}
										>
											<Icon aria-hidden strokeWidth={1.75} className="h-3.5 w-3.5 shrink-0" />
											<span className="min-w-0">{section.label}</span>
										</button>
									</li>
								);
							})}
						</ul>
					</div>
				))}
			</div>
		</nav>
	);
}
