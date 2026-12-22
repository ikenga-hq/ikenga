// Part 2 of first run: which folder to work in. Lists the projects Ikenga
// already has and the folders Claude Code has worked in, and opens the
// folder picker (the server's own folders, in a browser).

import { useQuery } from '@tanstack/react-query';
import { Folder } from 'lucide-react';
import { useMemo, useState } from 'react';

import { shortPath } from '@/lib/home';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	type ClaudeProjectEntry,
	listClaudeProjects,
	type Project,
	projectCreate,
} from '@/lib/tauri-cmd';
import { open as openDialog } from '@/lib/transport/dialog-shim';
import { honestRpcError } from '@/lib/transport/unavailable';
import { PanelButton } from '@/shell/notifications/needs-you-row';

import { Choice, LIST, Row } from './row';

/** What is stored about the chosen folder. */
export interface ProjectChoice {
	mode: 'detected';
	projectId: string | null;
	projectName: string;
	projectRoot: string;
}

export interface FolderOption {
	path: string;
	name: string;
	/** False when the folder is a guess that nothing on disk confirmed. */
	sure: boolean;
}

const FIRST_FEW = 4;

const trimmed = (p: string) => p.replace(/[/\\]+$/, '') || p;
const baseName = (p: string) => trimmed(p).split(/[/\\]/).pop() || p;

function projectAt(projects: readonly Project[], path: string): Project | undefined {
	return projects.find(
		(p) => p.archived_at == null && p.root_path && trimmed(p.root_path) === trimmed(path)
	);
}

/** Ids match `/^[a-z0-9][a-z0-9_-]{0,63}$/`; unused ones only, archived included. */
function newProjectId(name: string, projects: readonly Project[]): string {
	const base =
		name
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, '-')
			.replace(/^[^a-z0-9]+/, '')
			.replace(/-+$/, '')
			.slice(0, 56) || 'project';
	const taken = new Set(projects.map((p) => p.id));
	let id = base;
	for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
	return id;
}

/** Every folder on offer, best first, each once. */
export function folderOptions(
	picked: readonly string[],
	prior: ProjectChoice | null,
	projects: readonly Project[],
	activeId: string,
	worked: readonly ClaudeProjectEntry[]
): FolderOption[] {
	const out = new Map<string, FolderOption>();
	const add = (path: string, name: string, sure = true) => {
		const key = trimmed(path);
		if (!out.has(key))
			out.set(key, { path, name: projectAt(projects, path)?.display_name ?? name, sure });
	};
	for (const p of picked) add(p, baseName(p));
	if (prior) add(prior.projectRoot, prior.projectName);
	const mine = projects.filter((p) => p.archived_at == null && p.root_path);
	for (const p of [...mine].sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId)))
		add(p.root_path as string, p.display_name);
	for (const w of [...worked].sort(
		(a, b) =>
			Number(b.path_verified) - Number(a.path_verified) || b.last_modified_ms - a.last_modified_ms
	))
		add(w.path, baseName(w.display_path || w.path), w.path_verified);
	return [...out.values()];
}

/** Make the folder a project if it isn't one, and open it. */
export async function openProject(folder: FolderOption): Promise<Project> {
	let project = projectAt(useShellStore.getState().projects, folder.path);
	if (!project) {
		project = await projectCreate({
			id: newProjectId(folder.name, useShellStore.getState().projects),
			display_name: folder.name,
			root_path: folder.path,
		});
		await useShellStore.getState().refreshProjects();
	}
	await useShellStore.getState().setActiveProject(project.id);
	return project;
}

/** A stored answer from an earlier visit, whichever version wrote it. */
function priorChoice(payload: unknown): ProjectChoice | null {
	const p = payload as Partial<ProjectChoice> | null | undefined;
	if (p?.mode !== 'detected' || typeof p.projectRoot !== 'string') return null;
	return {
		mode: 'detected',
		projectId: p.projectId ?? null,
		projectName: p.projectName || baseName(p.projectRoot),
		projectRoot: p.projectRoot,
	};
}

/** `fresh`: ignore the answer from last time (the page was opened again). */
export function useFolders(fresh: boolean) {
	const projects = useShellStore((s) => s.projects);
	const activeId = useShellStore((s) => s.activeProjectId);
	const [prior] = useState(() =>
		fresh ? null : priorChoice(useShellStore.getState().onboarding.steps.project.payload)
	);
	const worked = useQuery({
		queryKey: ['onboarding', 'claude-projects'],
		queryFn: listClaudeProjects,
		refetchOnWindowFocus: false,
		retry: false,
	});
	const [picked, setPicked] = useState<string[]>([]);
	const [chosen, setChosen] = useState<string | null>(null);
	const options = useMemo(
		() => folderOptions(picked, prior, projects, activeId, worked.data ?? []),
		[picked, prior, projects, activeId, worked.data]
	);
	const selected =
		options.find((o) => o.path === (chosen ?? prior?.projectRoot)) ??
		options.find((o) => o.sure) ??
		null;
	return {
		options,
		selected,
		/** The person chose it, now or on an earlier visit. */
		explicit: chosen !== null || prior !== null,
		loading: worked.isLoading,
		error: worked.error ? honestRpcError(worked.error) : null,
		choose: setChosen,
		add: (path: string) => {
			setPicked((p) => [path, ...p.filter((x) => x !== path)]);
			setChosen(path);
		},
	};
}

export function ProjectRow({
	folders,
	remote,
}: {
	folders: ReturnType<typeof useFolders>;
	remote: boolean;
}) {
	const { options, selected, loading, error } = folders;
	const [all, setAll] = useState(false);
	const [pickError, setPickError] = useState<string | null>(null);
	const few = options.slice(0, FIRST_FEW);
	// Never hide the selected one behind "Show more".
	const shown =
		all || !selected || few.includes(selected) ? (all ? options : few) : [...few, selected];
	const pick = async () => {
		setPickError(null);
		try {
			const path = await openDialog({ directory: true, multiple: false });
			if (typeof path === 'string' && path) folders.add(path);
		} catch (err) {
			setPickError(honestRpcError(err));
		}
	};
	return (
		<Row
			id="project"
			number={2}
			title="Choose a project folder"
			detail={
				remote
					? 'Sessions, files and artifacts stay with the project, on the server.'
					: 'Sessions, files and artifacts stay with the project.'
			}
			state={loading ? 'loading' : error ? 'failed' : options.length ? 'ready' : 'empty'}
		>
			<div className={LIST}>
				{options.length > 0 && (
					<div role="radiogroup" aria-label="Project folder" className="flex flex-col gap-0.5">
						{shown.map((o) => (
							<Choice
								key={o.path}
								testId="first-run-folder"
								name="first-run-folder"
								checked={o === selected}
								onChoose={() => folders.choose(o.path)}
								mark={<Folder className="h-4 w-4" strokeWidth={1.6} />}
								title={o.name}
								detail={shortPath(o.path)}
								mono
								aside={o.sure ? undefined : 'May have moved'}
							/>
						))}
					</div>
				)}
				{loading ? (
					<p role="status" className="px-3 py-2 text-[13px] text-muted-foreground">
						Looking for folders you've worked in…
					</p>
				) : error ? (
					<p role="alert" className="px-3 py-2 text-[13px] text-muted-foreground">
						Couldn't look for folders you've worked in: {error}
					</p>
				) : (
					options.length === 0 && (
						<p className="px-3 py-2 text-[13px] text-muted-foreground">
							No folders to suggest yet.
						</p>
					)
				)}
				<div className="mt-0.5 flex flex-wrap items-center gap-2 border-t border-border-soft pt-1">
					<PanelButton kind="quiet" onClick={() => void pick()}>
						{options.length ? 'Choose another folder…' : 'Choose a folder…'}
					</PanelButton>
					{!all && options.length > shown.length && (
						<PanelButton kind="quiet" onClick={() => setAll(true)}>
							Show {options.length - shown.length} more
						</PanelButton>
					)}
				</div>
			</div>
			{pickError && (
				<p role="alert" className="text-xs text-[var(--danger-text)]">
					Couldn't open the folder list: {pickError}
				</p>
			)}
		</Row>
	);
}
