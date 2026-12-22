// Phase 0 (projects-first-class) — Settings → Projects.
//
// CRUD + archive surface for the durable `projects` table (migration 0015).
// Per the plan, this replaces the old "Claude project roots" section in
// Storage. The active-project switcher lives in the activity bar and the
// ⌘P command palette; this route is for management only.

import { useState } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { open as openDialog } from '@/lib/transport/dialog-shim';
import {
	Archive,
	ChevronDown,
	FolderOpen,
	FolderPlus,
	LogIn,
	Pencil,
	Plus,
	RotateCcw,
	Sparkles,
} from 'lucide-react';

import { iykeLayoutReset } from '@/lib/iyke/layout';

import { FileRootsSectionBody } from './-components/file-roots';

import { Button } from '@/components/ui/button';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { cn } from '@/components/ui/utils';
import { Switch } from '@/components/ui/switch';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { SettingsBody, SettingsCard, SettingsEmpty, SettingsRow } from '@/shell/settings/section';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	type Project,
	type ProjectCreateArgs,
	projectArchive,
	projectCreate,
	projectInventory,
	projectScaffoldClaude,
	projectUpdate,
} from '@/lib/tauri-cmd';

// Default-project slug is reserved by Rust (`is_default = 1`). Refuse archive
// from the FE too so the user sees an explanatory error instead of round-
// tripping a 500.
const DEFAULT_ID = 'default';

// A small palette to seed the picker — users can paste any 7-char hex too.
const PRESET_COLORS = [
	'#7c7c7c',
	'#4f8cff',
	'#22c55e',
	'#f97316',
	'#a855f7',
	'#ef4444',
	'#14b8a6',
	'#eab308',
];

// Mode for the "Add project" dialog. `adopt` and `init` differ only in
// whether we scaffold a `.claude/` stub before calling projectCreate.
// `manual` keeps the original behaviour (form-only, no folder picker
// pre-flight).
type AddMode = 'adopt' | 'init' | 'manual' | null;

function ProjectsPage() {
	const projects = useShellStore((s) => s.projects);
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const refreshProjects = useShellStore((s) => s.refreshProjects);
	const setActiveProject = useShellStore((s) => s.setActiveProject);
	const claudeWatchEnabled = useShellStore((s) => s.claudeWatchEnabled);
	const setClaudeWatchEnabled = useShellStore((s) => s.setClaudeWatchEnabled);
	const navigate = useNavigate();
	const [editing, setEditing] = useState<Project | null>(null);
	const [addMode, setAddMode] = useState<AddMode>(null);
	const [prefilledRoot, setPrefilledRoot] = useState<string>('');
	const [error, setError] = useState<string | null>(null);

	const visible = projects.slice().sort((a, b) => {
		// Archived last; otherwise honor position then created_at.
		const aArc = a.archived_at != null ? 1 : 0;
		const bArc = b.archived_at != null ? 1 : 0;
		if (aArc !== bArc) return aArc - bArc;
		if (a.position !== b.position) return a.position - b.position;
		return a.created_at - b.created_at;
	});

	async function handleArchive(project: Project) {
		if (project.id === DEFAULT_ID) {
			setError('The Default project can’t be archived.');
			return;
		}
		const ok = await confirmDialog(
			'It leaves this list and the project switcher. Its files and everything Ikenga knows about it stay, but it can’t be brought back from here yet.',
			{ title: `Archive ${project.display_name}?`, kind: 'warning', okLabel: 'Archive' }
		);
		if (!ok) return;
		try {
			await projectArchive(project.id);
			await refreshProjects();
			setError(null);
		} catch (e) {
			setError((e as Error).message);
		}
	}

	async function handleOpenInShell(project: Project) {
		try {
			await setActiveProject(project.id);
			await navigate({ to: '/' });
			setError(null);
		} catch (e) {
			setError((e as Error).message);
		}
	}

	async function handleAdoptExisting() {
		setError(null);
		const picked = await openDialog({ directory: true, multiple: false });
		if (typeof picked !== 'string') return;
		setPrefilledRoot(picked);
		setAddMode('adopt');
	}

	async function handleInitialiseNew() {
		setError(null);
		const picked = await openDialog({ directory: true, multiple: false });
		if (typeof picked !== 'string') return;
		try {
			await projectScaffoldClaude(picked);
			setPrefilledRoot(picked);
			setAddMode('init');
		} catch (e) {
			setError(`Couldn’t set up ${picked}: ${(e as Error).message}`);
		}
	}

	async function handleResetLayout(project: Project) {
		const ok = await confirmDialog(
			'Next time you switch to it, it takes the panes you have open then. Terminals and files aren’t touched.',
			{
				title: `Forget the panes saved for ${project.display_name}?`,
				kind: 'warning',
				okLabel: 'Forget them',
			}
		);
		if (!ok) return;
		try {
			await iykeLayoutReset(project.id);
			setError(null);
		} catch (e) {
			setError((e as Error).message);
		}
	}

	return (
		<SettingsBody>
			{error && (
				<div role="alert" className="text-xs text-[var(--danger-text)]">
					{error}
				</div>
			)}

			<SettingsCard
				title="Your projects"
				anchor="projects"
				aside={
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button size="sm">
								<Plus className="mr-1 h-3.5 w-3.5" />
								Add project
								<ChevronDown className="ml-1 h-3.5 w-3.5" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-64">
							<DropdownMenuItem onSelect={() => void handleAdoptExisting()}>
								<FolderOpen className="mr-2 h-3.5 w-3.5" />
								<div className="flex flex-col">
									<span>Use a folder you have…</span>
									<span className="text-xs text-muted-foreground">Its files stay as they are</span>
								</div>
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={() => void handleInitialiseNew()}>
								<Sparkles className="mr-2 h-3.5 w-3.5" />
								<div className="flex flex-col">
									<span>Start a new one…</span>
									<span className="text-xs text-muted-foreground">
										Adds a <code>CLAUDE.md</code> and an empty <code>.claude</code> folder
									</span>
								</div>
							</DropdownMenuItem>
							<DropdownMenuItem
								onSelect={() => {
									setPrefilledRoot('');
									setAddMode('manual');
								}}
							>
								<Pencil className="mr-2 h-3.5 w-3.5" />
								<div className="flex flex-col">
									<span>Type the details…</span>
									<span className="text-xs text-muted-foreground">Name, folder and colour</span>
								</div>
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				}
			>
				<ul className="divide-y divide-border">
					{visible.length === 0 && (
						<li>
							<SettingsEmpty title="No projects to show">
								There is always a Default one, so this list hasn’t loaded.{' '}
								<button
									type="button"
									className="text-foreground underline"
									onClick={() => void refreshProjects()}
								>
									Try again
								</button>
							</SettingsEmpty>
						</li>
					)}
					{visible.map((p) => (
						<ProjectRow
							key={p.id}
							project={p}
							isActive={p.id === activeProjectId}
							onEdit={() => setEditing(p)}
							onOpenInShell={() => void handleOpenInShell(p)}
							onResetLayout={() => void handleResetLayout(p)}
							onArchive={() => void handleArchive(p)}
						/>
					))}
				</ul>
			</SettingsCard>

			<SettingsCard
				title={`Other folders agents may use in ${projects.find((p) => p.id === activeProjectId)?.display_name ?? 'this project'}`}
				anchor="projects.extraRoots"
			>
				<FileRootsSectionBody />
			</SettingsCard>

			<SettingsCard title="Agent files">
				<SettingsRow
					label="Watch agent files"
					desc="The list of skills and commands updates when the files change."
				>
					<Switch
						aria-label="Watch agent files"
						checked={claudeWatchEnabled}
						onCheckedChange={setClaudeWatchEnabled}
					/>
				</SettingsRow>
			</SettingsCard>

			{addMode !== null && (
				<ProjectDialog
					project={null}
					initialRootPath={prefilledRoot}
					addMode={addMode}
					onClose={() => {
						setAddMode(null);
						setPrefilledRoot('');
						setError(null);
					}}
					onSaved={async () => {
						setAddMode(null);
						setPrefilledRoot('');
						await refreshProjects();
					}}
				/>
			)}
			{editing && (
				<ProjectDialog
					project={editing}
					onClose={() => {
						setEditing(null);
						setError(null);
					}}
					onSaved={async () => {
						setEditing(null);
						await refreshProjects();
					}}
				/>
			)}
		</SettingsBody>
	);
}

interface ProjectDialogProps {
	project: Project | null;
	initialRootPath?: string;
	addMode?: AddMode;
	onClose: () => void;
	onSaved: () => Promise<void> | void;
}

function ProjectDialog({
	project,
	initialRootPath,
	addMode,
	onClose,
	onSaved,
}: ProjectDialogProps) {
	const isEdit = project !== null;
	// Pre-fill display_name from the basename of the chosen folder when the
	// dialog is opened via Adopt/Initialise. Manual mode leaves it blank.
	const seededName = !isEdit && initialRootPath ? basename(initialRootPath) : '';
	const [displayName, setDisplayName] = useState(project?.display_name ?? seededName);
	const [slug, setSlug] = useState(project?.id ?? (seededName ? slugify(seededName) : ''));
	const [rootPath, setRootPath] = useState(project?.root_path ?? initialRootPath ?? '');
	const [icon, setIcon] = useState(project?.icon ?? '');
	const [color, setColor] = useState(project?.color ?? PRESET_COLORS[0]);
	const [description, setDescription] = useState(project?.description ?? '');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// Naive slug auto-derive while creating (only if user hasn't typed one).
	const slugTouched = isEdit || slug.length > 0;
	function handleDisplayNameChange(next: string) {
		setDisplayName(next);
		if (!slugTouched && !isEdit) {
			setSlug(
				next
					.toLowerCase()
					.trim()
					.replace(/[^a-z0-9_-]+/g, '-')
					.replace(/^-+|-+$/g, '')
					.slice(0, 64)
			);
		}
	}

	async function pickRoot() {
		const picked = await openDialog({ directory: true, multiple: false });
		if (typeof picked === 'string') setRootPath(picked);
	}

	async function handleSave() {
		setBusy(true);
		setError(null);
		try {
			if (isEdit && project) {
				await projectUpdate(project.id, {
					display_name: displayName.trim(),
					root_path: rootPath.trim() || null,
					icon: icon.trim() || null,
					color: color || null,
					description: description.trim() || null,
				});
			} else {
				const args: ProjectCreateArgs = {
					id: slug.trim(),
					display_name: displayName.trim(),
					root_path: rootPath.trim() || null,
					icon: icon.trim() || null,
					color: color || null,
					description: description.trim() || null,
				};
				await projectCreate(args);
			}
			await onSaved();
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setBusy(false);
		}
	}

	const canSave =
		displayName.trim().length > 0 && (isEdit || /^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug.trim()));

	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>
						{isEdit
							? 'Edit project'
							: addMode === 'adopt'
								? 'Add a folder you have'
								: addMode === 'init'
									? 'Start a new project'
									: 'New project'}
					</DialogTitle>
					<DialogDescription>
						{isEdit
							? 'Its short name can’t change.'
							: addMode === 'init'
								? 'A CLAUDE.md and an empty .claude folder are in place. Check the name.'
								: addMode === 'adopt'
									? 'Check the name.'
									: 'Sessions, packages, layout and to-dos each belong to a project.'}
					</DialogDescription>
				</DialogHeader>

				<div className="space-y-3">
					<div className="space-y-1">
						<label className="text-xs font-medium text-muted-foreground">Name</label>
						<Input
							value={displayName}
							onChange={(e) => handleDisplayNameChange(e.target.value)}
							placeholder="Royalti Web"
							autoFocus
						/>
					</div>

					<div className="space-y-1">
						<label className="text-xs font-medium text-muted-foreground">
							Short name{!isEdit && <span className="text-destructive"> *</span>}
						</label>
						<Input
							value={slug}
							onChange={(e) => setSlug(e.target.value)}
							placeholder="royalti-web"
							disabled={isEdit}
							spellCheck={false}
							className="font-mono"
						/>
						{!isEdit && (
							<p className="text-xs text-muted-foreground">
								Lowercase letters, digits, <code>-</code>, <code>_</code>. 64 characters at most.
								It’s used in links and can’t change.
							</p>
						)}
					</div>

					<div className="space-y-1">
						<label className="text-xs font-medium text-muted-foreground">Folder (optional)</label>
						<div className="flex gap-2">
							<Input
								value={rootPath}
								onChange={(e) => setRootPath(e.target.value)}
								placeholder="/home/me/code/project"
								spellCheck={false}
								className="font-mono text-xs"
							/>
							<Button type="button" variant="outline" size="sm" onClick={() => void pickRoot()}>
								<FolderOpen className="h-3.5 w-3.5" />
							</Button>
						</div>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<div className="space-y-1">
							<label className="text-xs font-medium text-muted-foreground">Icon (emoji)</label>
							<Input
								value={icon}
								onChange={(e) => setIcon(e.target.value)}
								placeholder="🎵"
								maxLength={8}
							/>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-muted-foreground">Color</label>
							<div className="flex items-center gap-2">
								<input
									type="color"
									value={color}
									onChange={(e) => setColor(e.target.value)}
									className="h-9 w-9 cursor-pointer rounded border border-input bg-transparent"
									aria-label="Project color"
								/>
								<div className="flex flex-wrap gap-1">
									{PRESET_COLORS.map((c) => (
										<button
											key={c}
											type="button"
											onClick={() => setColor(c)}
											className={cn(
												'h-5 w-5 rounded-full border border-border transition-transform',
												color === c && 'scale-110 ring-2 ring-ring'
											)}
											style={{ background: c }}
											aria-label={`Pick ${c}`}
										/>
									))}
								</div>
							</div>
						</div>
					</div>

					<div className="space-y-1">
						<label className="text-xs font-medium text-muted-foreground">What it’s for</label>
						<Input
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							placeholder="What lives here?"
						/>
					</div>

					{error && <p className="text-xs text-[var(--danger-text)]">{error}</p>}
				</div>

				<DialogFooter className="flex-row sm:justify-end">
					<Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button size="sm" onClick={() => void handleSave()} disabled={busy || !canSave}>
						{isEdit ? (
							<>
								<Pencil className="mr-1 h-3.5 w-3.5" />
								Save
							</>
						) : (
							<>
								<FolderPlus className="mr-1 h-3.5 w-3.5" />
								Create
							</>
						)}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

// ── ProjectRow ───────────────────────────────────────────────────────────

interface ProjectRowProps {
	project: Project;
	isActive: boolean;
	onEdit: () => void;
	onOpenInShell: () => void;
	onResetLayout: () => void;
	onArchive: () => void;
}

function ProjectRow({
	project: p,
	isActive,
	onEdit,
	onOpenInShell,
	onResetLayout,
	onArchive,
}: ProjectRowProps) {
	const inv = useQuery({
		queryKey: ['project-inventory', p.id, p.root_path] as const,
		queryFn: () => projectInventory(p.root_path),
		staleTime: 30_000,
	});
	const total = (inv.data?.skills ?? 0) + (inv.data?.commands ?? 0) + (inv.data?.mcp ?? 0);
	const summary = inv.isLoading
		? 'Counting…'
		: !inv.data
			? 'Couldn’t count its agent files'
			: inv.data.root_path == null
				? 'No folder'
				: total === 0 && !inv.data.has_claude_dir
					? 'No agent files'
					: `${inv.data.skills} skill${inv.data.skills === 1 ? '' : 's'} · ${inv.data.commands} command${inv.data.commands === 1 ? '' : 's'}`;

	return (
		<li
			className={cn(
				'grid grid-cols-1 @min-[44rem]/settings:grid-cols-[1.6fr_1.5fr_1fr_auto] items-center gap-3 px-4 py-2.5 text-[13px]',
				p.archived_at != null && 'opacity-60'
			)}
		>
			<div className="flex flex-col min-w-0 gap-0.5">
				<div className="flex items-center gap-2 min-w-0">
					<span
						aria-hidden
						className="inline-block h-3 w-3 shrink-0 rounded-full border border-border"
						style={{ background: p.color ?? '#7c7c7c' }}
					/>
					{p.icon && <span className="text-base leading-none">{p.icon}</span>}
					<span className="truncate font-medium text-foreground">{p.display_name}</span>
					{isActive && (
						<span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
							Open now
						</span>
					)}
					{p.is_default && (
						<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
							Default
						</span>
					)}
					{p.archived_at != null && (
						<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
							Archived
						</span>
					)}
				</div>
				<span className="truncate font-mono text-xs text-muted-foreground">{p.id}</span>
			</div>
			<div
				className="min-w-0 truncate font-mono text-xs text-muted-foreground"
				title={p.root_path ?? ''}
			>
				{p.root_path ?? <span className="italic">(none)</span>}
			</div>
			<div className="min-w-0 truncate font-mono text-xs text-muted-foreground">{summary}</div>
			<div className="flex shrink-0 items-center gap-1">
				<Button
					variant="ghost"
					size="sm"
					onClick={onOpenInShell}
					disabled={p.archived_at != null}
					aria-label={`Open ${p.display_name}`}
					title="Open this project"
				>
					<LogIn className="h-3.5 w-3.5" />
				</Button>
				<Button variant="ghost" size="sm" onClick={onEdit} aria-label={`Edit ${p.display_name}`}>
					<Pencil className="h-3.5 w-3.5" />
				</Button>
				<Button
					variant="ghost"
					size="sm"
					onClick={onResetLayout}
					disabled={p.archived_at != null}
					aria-label={`Forget the panes saved for ${p.display_name}`}
					title="Forget its saved panes"
				>
					<RotateCcw className="h-3.5 w-3.5" />
				</Button>
				<Button
					variant="ghost"
					size="sm"
					onClick={onArchive}
					disabled={p.is_default || p.archived_at != null}
					aria-label={`Archive ${p.display_name}`}
					className="text-muted-foreground hover:text-[var(--danger-text)]"
				>
					<Archive className="h-3.5 w-3.5" />
				</Button>
			</div>
		</li>
	);
}

function basename(p: string): string {
	const trimmed = p.replace(/[/\\]+$/, '');
	const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
	return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function slugify(s: string): string {
	return s
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 64);
}

export const Route = createFileRoute('/settings/projects')({
	component: ProjectsPage,
});
