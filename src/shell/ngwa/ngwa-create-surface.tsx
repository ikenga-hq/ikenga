// Create: name it, say what it does, choose where it works. What will be
// written is on the right the whole time, and nothing is until Create.

import { useId, useMemo, useState } from 'react';
import {
	AppWindow,
	Clock,
	Code2,
	Cpu,
	FileCode,
	Folder,
	PlaySquare,
	RefreshCw,
	ShieldCheck,
	Terminal,
	User,
	Zap,
} from 'lucide-react';
import { cn } from '@/components/ui/utils';
import { MODEL_CATALOG } from '@/lib/model-catalog';
import { pkgScaffold, type PkgScaffoldParams, type PkgScaffoldResult } from '@/lib/tauri-cmd';
import { useShellStore } from '@/lib/shell/shell-store';
import { useCompanionStore } from '@/shell/companion/companion-store';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { FOCUS, NgwaPage, Note, SideHeading } from './ngwa-page';
import { ChoiceCard } from './sheet-frame';

export type EquipmentKind =
	| 'skill'
	| 'agent'
	| 'command'
	| 'hook'
	| 'workflow'
	| 'schedule'
	| 'artifact'
	| 'app'
	| 'tool'
	| 'engine'
	| 'sidecar'
	| 'project';

export interface KindDef {
	kind: EquipmentKind;
	name: string;
	desc: string;
	icon: React.ComponentType<{ className?: string }>;
	templateBadge: string;
	headFile: string;
	q2Title: string;
	q2Placeholder: string;
	q4Title: string;
	q4Desc: string;
	chips: string[];
	files: { name: string; role: string }[];
}

export const KIND_DEFS: KindDef[] = [
	{
		kind: 'artifact',
		name: 'Artifact',
		desc: 'A page an agent writes and you read in a pane.',
		icon: FileCode,
		templateBadge: '_blueprints/artifact',
		headFile: 'index.html',
		q2Title: 'What it shows',
		q2Placeholder: 'Interactive dependency graph visualization mapping package imports and circular dependencies with zoomable canvas.',
		q4Title: 'What it uses',
		q4Desc: 'Added to the page for it.',
		chips: ['iframe-sandbox', 'd3-charts', 'svg-export', 'dark-mode', 'tailwind-cdn'],
		files: [
			{ name: 'index.html', role: 'interactive HTML container' },
			{ name: 'style.css', role: 'optional scoped styles' },
		],
	},
	{
		kind: 'app',
		name: 'App',
		desc: 'A small app that opens in a pane.',
		icon: AppWindow,
		templateBadge: '_templates/ui-iframe',
		headFile: 'manifest.json',
		q2Title: 'What it does',
		q2Placeholder: 'Database inspector mini-app querying local SQLite tables with pagination, schema visualizer, and row editing.',
		q4Title: 'What it asks for',
		q4Desc: 'Whoever installs it has to allow these.',
		chips: ['db_query', 'fs_read', 'viewer_mount', 'clipboard', 'storage'],
		files: [
			{ name: 'manifest.json', role: 'id, kind, permissions, entry' },
			{ name: 'package.json', role: 'name, version, scripts' },
			{ name: 'index.html', role: 'shell mount target' },
			{ name: 'src/main.ts', role: 'app entrypoint' },
		],
	},
	{
		kind: 'tool',
		name: 'Tool',
		desc: 'Something every engine can call while it works.',
		icon: Code2,
		templateBadge: '_templates/mcp',
		headFile: 'manifest.json',
		q2Title: 'What it does',
		q2Placeholder: 'Local Git MCP server providing git_status, git_diff, and git_log tools over stdio JSON-RPC.',
		q4Title: 'How it is reached, and what it asks for',
		q4Desc: 'Whoever installs it has to allow these.',
		chips: ['stdio', 'http', 'shell_execute', 'fs_read', 'net'],
		files: [
			{ name: 'manifest.json', role: 'mcp config, transport, schema' },
			{ name: 'package.json', role: 'server dependencies' },
			{ name: 'src/index.ts', role: 'MCP server implementation' },
			{ name: 'README.md', role: 'tools reference and usage' },
		],
	},
	{
		kind: 'engine',
		name: 'Engine',
		desc: 'Lets Ikenga run another agent program.',
		icon: Cpu,
		templateBadge: '_templates/engine',
		headFile: 'manifest.json',
		q2Title: 'Which program it runs',
		q2Placeholder: 'Custom LLM orchestrator streaming token events and tool calls from local vLLM or Ollama instance.',
		q4Title: 'What it can do',
		q4Desc: 'Ikenga only offers what the engine can do.',
		chips: ['streaming', 'tool-calls', 'json-logs', 'context-window', 'cancellation'],
		files: [
			{ name: 'manifest.json', role: 'engine id, binary, capabilities' },
			{ name: 'adapter.ts', role: 'CLI process wrapper' },
			{ name: 'README.md', role: 'setup instructions' },
		],
	},
	{
		kind: 'sidecar',
		name: 'Service',
		desc: 'Runs in the background and is started again if it stops.',
		icon: PlaySquare,
		templateBadge: '_templates/sidecar',
		headFile: 'manifest.json',
		q2Title: 'What it does',
		q2Placeholder: 'Fast file-watcher and build sidecar that generates TypeScript declarations and notifies the shell on file change.',
		q4Title: 'How it is looked after',
		q4Desc: 'When it is started again and how it is watched.',
		chips: ['restart-on-save', 'health-probe', 'stdout-tail', 'auto-restart', 'ipc-pipe'],
		files: [
			{ name: 'manifest.json', role: 'daemon config, restart policy' },
			{ name: 'run.sh', role: 'start script' },
			{ name: 'package.json', role: 'dependencies' },
		],
	},
	{
		kind: 'skill',
		name: 'Skill',
		desc: 'Instructions an agent reads when it needs them.',
		icon: Zap,
		templateBadge: '_templates/skill',
		headFile: 'SKILL.md',
		q2Title: 'What it does',
		q2Placeholder: "Turn a range of merged PRs into release notes in this repo's voice: group by user-visible change, drop refactors, link each line to its PR.",
		q4Title: 'Tools it may use',
		q4Desc: 'It can only ask. The session’s own limits still apply.',
		chips: ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit', 'WebFetch', 'Agent', 'Skill'],
		files: [
			{ name: 'manifest.json', role: 'id, kind, empty permissions' },
			{ name: 'package.json', role: 'name, version 0.1.0' },
			{ name: 'README.md', role: 'what it is, how to install' },
			{ name: 'SKILL.md', role: 'frontmatter + body' },
		],
	},
	{
		kind: 'agent',
		name: 'Agent',
		desc: 'An agent with its own instructions and tools.',
		icon: User,
		templateBadge: '_blueprints/agent',
		headFile: 'agent.md',
		q2Title: 'What it does',
		q2Placeholder: 'Autonomous test runner that inspects modified files, executes relevant unit tests, and formats concise regression reports.',
		q4Title: 'Tools it may use',
		q4Desc: 'It can’t use any others.',
		chips: ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit', 'WebFetch', 'Mcp', 'Chi'],
		files: [
			{ name: 'agent.md', role: 'frontmatter, system prompt, tools' },
			{ name: 'instructions.md', role: 'supporting guidelines' },
		],
	},
	{
		kind: 'command',
		name: 'Command',
		desc: 'Something you type after a slash.',
		icon: Terminal,
		templateBadge: '_blueprints/command',
		headFile: 'command.md',
		q2Title: 'What it asks the agent to do',
		q2Placeholder: 'Generate git commit messages following Conventional Commits format based on git diff of staged files with concise bullet points.',
		q4Title: 'Model',
		q4Desc: 'Used when someone runs it.',
		chips: [
			MODEL_CATALOG.aliases.sonnet,
			MODEL_CATALOG.aliases.opus,
			'gemini-2.5-pro',
			'gpt-6.3-astra',
		],
		files: [
			{ name: 'command.md', role: 'slash prompt template + hints' },
		],
	},
	{
		kind: 'hook',
		name: 'Hook',
		desc: 'Runs by itself before or after something an agent does.',
		icon: ShieldCheck,
		templateBadge: '_blueprints/hook',
		headFile: 'hook.sh',
		q2Title: 'What it does',
		q2Placeholder: 'Lint staged TypeScript files with Biome before tool execution and format modified files automatically.',
		q4Title: 'When it runs',
		q4Desc: 'It runs without asking you each time.',
		chips: ['PostToolUse', 'PreToolUse', 'SessionStart', 'SessionEnd'],
		files: [
			{ name: 'hook.sh', role: 'executable shell hook' },
		],
	},
	{
		kind: 'workflow',
		name: 'Workflow',
		desc: 'Steps an agent follows in order.',
		icon: RefreshCw,
		templateBadge: '_blueprints/workflow',
		headFile: 'workflow.md',
		q2Title: 'What it does',
		q2Placeholder: 'Three-phase release verification: automated test pass, changelog draft compilation, and semver tag check.',
		q4Title: 'Its steps',
		q4Desc: 'In this order.',
		chips: ['research', 'plan', 'build', 'verify', 'deploy'],
		files: [
			{ name: 'workflow.md', role: 'step markdown with auto-fences' },
		],
	},
	{
		kind: 'schedule',
		name: 'Schedule',
		desc: 'Starts a run at a set time.',
		icon: Clock,
		templateBadge: '_blueprints/schedule',
		headFile: 'schedule.json',
		q2Title: 'What it does',
		q2Placeholder: 'Nightly health audit scanning dependencies for security advisories and outdated npm packages.',
		q4Title: 'How often',
		q4Desc: 'You can change the time later.',
		chips: ['daily 05:00', 'hourly', 'weekdays 09:00', 'weekly Mon', 'monthly 1st'],
		files: [
			{ name: 'schedule.json', role: 'cron config and prompt' },
		],
	},
	{
		kind: 'project',
		name: 'Project',
		desc: 'A folder with its own instructions and tools.',
		icon: Folder,
		templateBadge: '_blueprints/project',
		headFile: 'CLAUDE.md',
		q2Title: 'What it is',
		q2Placeholder: 'Frontend component library with Tailwind design tokens, Storybook stories, and Vitest test suite.',
		q4Title: 'Start it with',
		q4Desc: 'Put in the folder for you.',
		chips: ['claude-md', 'rules', 'agents', 'skills'],
		files: [
			{ name: 'CLAUDE.md', role: 'repo instructions & auto-fences' },
			{ name: '.claude/settings.json', role: 'project settings' },
		],
	},
];

/** One file is ready to use as it is; a package has to be built first. */
const KIND_GROUPS: ReadonlyArray<{ label: string; kinds: readonly EquipmentKind[] }> = [
	{ label: 'One file', kinds: ['skill', 'agent', 'command', 'hook'] },
	{ label: 'Package', kinds: ['app', 'tool', 'engine', 'sidecar', 'workflow', 'schedule'] },
	{ label: 'For a project', kinds: ['artifact', 'project'] },
];

export interface NgwaCreateSurfaceProps {
	initialKind?: string;
	initialScope?: string;
	/** What is installed, so a name that is taken is caught here. */
	taken?: ReadonlyArray<{ id: string; kind: string; name: string }>;
	/** Something was written: read what is installed again. */
	onCreated?: () => void;
	onOpenItem?: (id: string) => void;
}

export function NgwaCreateSurface({
	initialKind,
	initialScope,
	taken = [],
	onOpenItem,
	onCreated,
}: NgwaCreateSurfaceProps) {
	const nameInputId = useId();
	const descInputId = useId();

	// Active project from Zustand store
	const projects = useShellStore((s) => s.projects);
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const activeProject = projects.find((p) => p.id === activeProjectId) ?? projects[0];
	const projectName = activeProject?.display_name || activeProject?.id || 'this project';

	// Selected kind
	const [selectedKind, setSelectedKind] = useState<EquipmentKind>(() => {
		const match = KIND_DEFS.find((d) => d.kind === initialKind);
		return match ? match.kind : 'skill';
	});

	const activeDef = useMemo(
		() => KIND_DEFS.find((d) => d.kind === selectedKind) ?? KIND_DEFS[5],
		[selectedKind]
	);

	// Form values
	const [slug, setSlug] = useState('');
	const [description, setDescription] = useState('');
	const [scope, setScope] = useState<'personal' | 'project'>(() => {
		return initialScope === 'personal' ? 'personal' : 'project';
	});
	const [selectedChips, setSelectedChips] = useState<string[]>(() =>
		activeDef.chips.slice(0, 3)
	);

	// Submission states
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [lastResult, setLastResult] = useState<PkgScaffoldResult | null>(null);

	// Validation
	const isSlugValid = useMemo(() => {
		return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug.trim()) && slug.trim().length > 1;
	}, [slug]);

	const isDescValid = description.trim().length >= 20;
	const same = taken.find((t) => t.kind === selectedKind && t.name === slug.trim());
	const isValid = isSlugValid && isDescValid && !same;

	// Update defaults when kind switches
	const handleKindChange = (newKind: EquipmentKind) => {
		setSelectedKind(newKind);
		const def = KIND_DEFS.find((d) => d.kind === newKind);
		if (def) {
			setSelectedChips(def.chips.slice(0, 3));
		}
		setError(null);
	};

	const toggleChip = (chip: string) => {
		setSelectedChips((prev) =>
			prev.includes(chip) ? prev.filter((c) => c !== chip) : [...prev, chip]
		);
	};

	const pkgId = `io.royalti.${slug || 'unnamed'}`;
	const folderDisplay =
		scope === 'personal'
			? `~/.claude/${activeDef.kind === 'skill' ? 'skills' : activeDef.kind + 's'}/${slug || 'unnamed'}/`
			: `${projectName}/.claude/${activeDef.kind === 'skill' ? 'skills' : activeDef.kind + 's'}/${slug || 'unnamed'}/`;

	// Manifest preview JSON
	const manifestPreview = useMemo(() => {
		const obj = {
			id: pkgId,
			name: slug || 'unnamed',
			version: '0.1.0',
			ikenga_api: '1',
			kind: activeDef.kind,
			author: { name: 'Royalti', key: 'royalti' },
			permissions: { note: 'empty — a skill declares, never grants' },
		};
		return JSON.stringify(obj, null, 2);
	}, [pkgId, slug, activeDef.kind]);

	// Head file preview
	const headFilePreview = useMemo(() => {
		const descSnippet = description.trim().slice(0, 60) + (description.trim().length > 60 ? '...' : '');
		const toolsLine = selectedChips.join(', ');

		if (activeDef.headFile.endsWith('.html')) {
			return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${slug}</title>
</head>
<body>
  <h1>${slug}</h1>
  <p>${descSnippet}</p>
  <!-- ikenga:auto:start body -->
  <div id="content">Interactive artifact content will render here.</div>
  <!-- ikenga:auto:end body -->
</body>
</html>`;
		}

		if (activeDef.headFile.endsWith('.sh')) {
			return `#!/usr/bin/env bash
# Hook: ${slug}
# ${descSnippet}

<!-- ikenga:auto:start body -->
echo "Running hook for ${slug}..."
<!-- ikenga:auto:end body -->`;
		}

		if (activeDef.headFile.endsWith('.json')) {
			return `{
  "id": "${slug}",
  "cadence": "${selectedChips[0] || 'daily 05:00'}",
  "description": "${descSnippet}"
}`;
		}

		return `---
name: ${slug}
description: ${descSnippet}
allowed-tools: ${toolsLine}
---

<!-- ikenga:auto:start body -->
A Chi fills this in when you brief it. Edit freely: it
only rewrites between the fences.
<!-- ikenga:auto:end body -->`;
	}, [slug, description, selectedChips, activeDef.headFile]);

	// Execution: Scaffold
	const handleScaffold = async (briefChi = false) => {
		if (!isValid || isSubmitting) return;

		setIsSubmitting(true);
		setError(null);

		const scopeParam = scope === 'personal' ? 'personal' : (activeProject?.id ? `project:${activeProject.id}` : 'workspace');

		const params: PkgScaffoldParams = {
			kind: activeDef.kind,
			name: slug,
			slug: slug.trim(),
			description: description.trim(),
			scope: scopeParam,
			projectId: scope === 'project' ? activeProject?.id : null,
			tools: selectedChips,
			authorName: 'Royalti',
			authorKey: 'royalti',
		};

		try {
			const result = await pkgScaffold(params);
			setLastResult(result);
			// Ready for another; the one just made is in the list from now on.
			setSlug('');
			setDescription('');
			onCreated?.();

			if (briefChi) {
				// WP-26: Brief a Chi dispatch handoff
				const briefText = `Brief for newly scaffolded ${activeDef.name} "${slug}":\n` +
					`Description: ${description.trim()}\n` +
					`Target folder: ${result.targetFolder}\n` +
					`Allowed tools / capabilities: ${selectedChips.join(', ')}\n\n` +
					`Please populate the body between the <!-- ikenga:auto --> fences according to this specification.`;

				useCompanionStore.getState().setDraft(briefText);
				useCompanionStore.getState().setState('expanded');
				useCompanionStore.getState().focusDispatch();
			}
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			setError(message);
		} finally {
			setIsSubmitting(false);
		}
	};

	const input =
		'w-full rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-base)] px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground';
	const label = 'text-[13px] font-medium';
	const hint = 'text-xs text-muted-foreground';
	const wrong = 'text-xs text-[var(--danger-text)]';
	const noun = activeDef.name.toLowerCase();
	const why = !slug.trim()
		? 'Give it a name first.'
		: same || !isSlugValid
			? 'Change the name first.'
			: !isDescValid
				? 'Say what it does first.'
				: null;

	return (
		<NgwaPage
			testId="ngwa-create-surface"
			title="Create"
			subtitle="Nothing is written until you press Create."
			sideLabel="What will be written"
			side={
				<div className="min-h-0 flex-1 overflow-y-auto px-5 py-5" data-testid="ngwa-create-preview-col">
					<h2 className="text-xl font-medium [font-family:var(--font-display)]">What will be written</h2>
					<p className="pt-1 text-muted-foreground">
						{activeDef.files.length} {activeDef.files.length === 1 ? 'file' : 'files'} in{' '}
						<code className="font-mono text-xs [overflow-wrap:anywhere]">{folderDisplay}</code>
					</p>
					<ul className="pt-3">
						{activeDef.files.map((f) => (
							<li key={f.name} className="flex justify-between gap-3 py-0.5">
								<code className="font-mono text-xs">{f.name}</code>
							</li>
						))}
					</ul>
					<div className="pt-5">
						<SideHeading>{activeDef.headFile}</SideHeading>
						<pre className="overflow-x-auto whitespace-pre-wrap rounded-[var(--radius-sm)] border border-border bg-[var(--bg-base)] p-3 font-mono text-xs [overflow-wrap:anywhere]">
							{headFilePreview}
						</pre>
						<p className="pt-1.5 text-xs text-muted-foreground">
							An agent may only rewrite what is between the two marked lines.
						</p>
						{activeDef.files.some((f) => f.name === 'manifest.json') && activeDef.headFile !== 'manifest.json' && (
							<>
								<SideHeading>manifest.json</SideHeading>
								<pre className="overflow-x-auto whitespace-pre-wrap rounded-[var(--radius-sm)] border border-border bg-[var(--bg-base)] p-3 font-mono text-xs [overflow-wrap:anywhere]">
									{manifestPreview}
								</pre>
							</>
						)}
						{activeDef.headFile === 'manifest.json' && (
							<pre className="mt-3 overflow-x-auto whitespace-pre-wrap rounded-[var(--radius-sm)] border border-border bg-[var(--bg-base)] p-3 font-mono text-xs [overflow-wrap:anywhere]">
								{manifestPreview}
							</pre>
						)}
					</div>
				</div>
			}
		>
			<div className="flex flex-col gap-6 px-6 pb-8 @min-[46rem]/ngwa:flex-row">
				<nav
					aria-label="What to create"
					className="flex flex-none flex-row flex-wrap gap-x-6 gap-y-3 @min-[46rem]/ngwa:w-44 @min-[46rem]/ngwa:flex-col"
				>
					{KIND_GROUPS.map((g) => (
						<div key={g.label}>
							<h2 className="px-2 pb-1 text-sm font-semibold">{g.label}</h2>
							<ul className="flex flex-row flex-wrap @min-[46rem]/ngwa:flex-col">
								{g.kinds.map((k) => {
									const def = KIND_DEFS.find((d) => d.kind === k) as KindDef;
									const Icon = def.icon;
									const on = k === selectedKind;
									return (
										<li key={k}>
											<button
												type="button"
												onClick={() => handleKindChange(k)}
												data-testid={`kind-select-${k}`}
												aria-current={on ? 'true' : undefined}
												className={cn(
													'flex h-[30px] w-full items-center gap-2.5 rounded-[var(--radius-sm)] px-2 text-left text-[13px] hover:bg-[var(--bg-raised)]',
													FOCUS,
													on && 'bg-[var(--bg-raised)] font-medium'
												)}
											>
												<Icon className="h-4 w-4 flex-none text-muted-foreground" />
												{def.name}
											</button>
										</li>
									);
								})}
							</ul>
						</div>
					))}
				</nav>

				<form
					className="flex min-w-0 max-w-[560px] flex-1 flex-col gap-5"
					onSubmit={(e) => {
						e.preventDefault();
						void handleScaffold(false);
					}}
				>
					<p className="text-muted-foreground">{activeDef.desc}</p>
					{error && (
						<Note tone="danger" title="Nothing was created">
							{error}
						</Note>
					)}
					{lastResult && (
						<Note title={`${lastResult.slug} is ready`} data-testid="scaffold-success-banner">
							{lastResult.filesWritten.length}{' '}
							{lastResult.filesWritten.length === 1 ? 'file was' : 'files were'} written to{' '}
							<code className="font-mono text-xs">{lastResult.targetFolder}</code>.
						</Note>
					)}

					<div className="flex flex-col gap-1.5">
						<label htmlFor={nameInputId} className={label}>
							Name
						</label>
						<input
							id={nameInputId}
							type="text"
							value={slug}
							onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/\s+/g, '-'))}
							placeholder="release-notes"
							autoComplete="off"
							spellCheck={false}
							aria-invalid={(slug !== '' && !isSlugValid) || Boolean(same) || undefined}
							aria-describedby={`${nameInputId}-hint`}
							className={cn(
								input,
								'h-[34px]',
								FOCUS,
								((slug !== '' && !isSlugValid) || same) && 'border-[var(--danger-mark)]'
							)}
							data-testid="input-slug"
						/>
						<span
							id={`${nameInputId}-hint`}
							className={same || (slug !== '' && !isSlugValid) ? wrong : hint}
						>
							{same ? (
								<>
									You already have {/^[aeiou]/.test(noun) ? 'an' : 'a'} {noun} called {same.name}. Pick
									another name{onOpenItem ? ', or ' : '.'}
									{onOpenItem && (
										<button
											type="button"
											onClick={() => onOpenItem(same.id)}
											className={cn('rounded-[var(--radius-xs)] underline underline-offset-2', FOCUS)}
										>
											open that one
										</button>
									)}
								</>
							) : (
								'Small letters, numbers and hyphens.'
							)}
						</span>
					</div>

					<div className="flex flex-col gap-1.5">
						<label htmlFor={descInputId} className={label}>
							{activeDef.q2Title}
						</label>
						<textarea
							id={descInputId}
							rows={4}
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							placeholder={activeDef.q2Placeholder}
							aria-describedby={`${descInputId}-hint`}
							className={cn(input, 'py-2', FOCUS)}
							data-testid="input-description"
						/>
						<span
							id={`${descInputId}-hint`}
							className={description !== '' && !isDescValid ? wrong : hint}
						>
							{description !== '' && !isDescValid
								? `A little more: ${20 - description.trim().length} more characters.`
								: 'Agents read this to decide when to use it.'}
						</span>
					</div>

					<fieldset className="m-0 border-0 p-0">
						<legend className={cn(label, 'pb-1.5')}>{activeDef.q4Title}</legend>
						<div className="flex flex-wrap gap-2">
							{activeDef.chips.map((chip) => (
								<label
									key={chip}
									className="flex h-[34px] cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--edge)] px-2.5 text-[13px] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
								>
									<input
										type="checkbox"
										checked={selectedChips.includes(chip)}
										onChange={() => toggleChip(chip)}
										data-testid={`chip-${chip}`}
										className="h-3.5 w-3.5 accent-[var(--primary)] outline-none"
									/>
									{chip}
								</label>
							))}
						</div>
						<p className={cn(hint, 'pt-1.5')}>{activeDef.q4Desc}</p>
					</fieldset>

					<fieldset className="m-0 border-0 p-0">
						<legend className={cn(label, 'pb-1.5')}>Where it works</legend>
						<div className="flex flex-wrap gap-3">
							<span data-testid="scope-project-btn" className="flex flex-1 basis-52">
								<ChoiceCard
									name={`${nameInputId}-where`}
									checked={scope === 'project'}
									title={`Only ${projectName}`}
									detail="Kept in the project’s folder"
									onChoose={() => setScope('project')}
								/>
							</span>
							<span data-testid="scope-personal-btn" className="flex flex-1 basis-52">
								<ChoiceCard
									name={`${nameInputId}-where`}
									checked={scope === 'personal'}
									title="Every project"
									detail="Kept in your home folder"
									onChoose={() => setScope('personal')}
								/>
							</span>
						</div>
					</fieldset>

					{selectedKind === 'hook' && (
						<Note tone="waiting" title="It runs without asking">
							A hook runs without asking you each time, with everything your account can do.
						</Note>
					)}

					<div className="flex flex-wrap items-center gap-2">
						<PanelButton
							kind="primary"
							type="submit"
							disabled={!isValid || isSubmitting}
							data-testid="scaffold-submit-btn"
						>
							{isSubmitting ? 'Creating…' : `Create ${noun}`}
						</PanelButton>
						<PanelButton
							kind="outline"
							disabled={!isValid || isSubmitting}
							onClick={() => void handleScaffold(true)}
							data-testid="scaffold-brief-btn"
						>
							Create and hand to Chi
						</PanelButton>
						{why && <span className={hint}>{why}</span>}
					</div>
				</form>
			</div>
		</NgwaPage>
	);
}
