// Artifacts: every page in the project, one row for each with its versions
// behind it, and the picked one beside the list.

import { useQuery } from '@tanstack/react-query';
import { ChevronDown, FolderOpen, MoreHorizontal, Plus, Star } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { type ArtifactFamily, familiesOf } from '@/lib/artifact/families';
import { markArtifact } from '@/lib/artifact/marks';
import { copyText } from '@/lib/clipboard';
import { usePaneStore } from '@/lib/panes/pane-store';
import { pathKey, splitPath } from '@/lib/paths/spelling';
import { useOnline } from '@/lib/pwa/use-online';
import { gapsText, useProjectArtifacts } from '@/lib/queries/project-artifacts';
import { openArtifactGrid } from '@/lib/shell/artifact-grid-recents';
import { useShellStore } from '@/lib/shell/shell-store';
import { type ArtifactRow, commentList, isRemoteWebSession } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { open as openDialog } from '@/lib/transport/dialog-shim';
import { useNow } from '@/lib/use-now';
import { ago, errorText, onDay, plural } from '@/lib/work-lists/words';
import { copyAsNewVersion } from '@/shell/artifact-studio/version-strip';
import { ArchetypeGlyph } from '@/shell/artifact-wizard/archetype-glyph';
import { ARCHETYPES, findArchetype } from '@/shell/artifact-wizard/archetypes';
import { useMayNot } from '@/shell/automations/use-access';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { folderIn } from '@/shell/search/match';
import {
	CouldNotRead,
	Empty,
	Group,
	ItemRow,
	Notice,
	Offline,
	Reading,
} from '@/shell/work-lists/list';
import { Facts, FIELD, ListPage } from '@/shell/work-lists/page';
import { HtmlFrame } from '@/viewer/renderers/html-frame';

const NO_KIND = 'none';
const kindOf = (r: ArtifactRow) => r.kind ?? NO_KIND;
const kindLabel = (kind: string) =>
	kind === NO_KIND ? 'No kind' : (findArchetype(kind)?.label ?? kind);
const KindGlyph = ({ kind }: { kind: string }) => (
	<ArchetypeGlyph
		name={kind === NO_KIND ? 'File' : (findArchetype(kind)?.glyphName ?? 'File')}
		className="h-4 w-4"
	/>
);

const nameOf = (path: string) => splitPath(path).name;

/** The folder a file is in, from the project's own. */
const folderOf = (path: string, root: string) =>
	folderIn(pathKey(path), pathKey(root)) || 'The project’s own folder';

export function sizeText(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const kb = bytes / 1024;
	return kb < 1024 ? `${Math.round(kb)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}

const go = (path: string) => usePaneStore.getState().navigateFocused(path);
function openStudio(path: string, vs?: string) {
	const { focusedId, addTab } = usePaneStore.getState();
	addTab(
		focusedId,
		vs
			? { kind: 'artifact-studio', path, density: 'compare', vs }
			: { kind: 'artifact-studio', path, density: 'loupe' }
	);
}
const newArtifact = (kind?: string) =>
	go(
		`/projects/new-artifact${kind && kind !== NO_KIND ? `?archetype=${encodeURIComponent(kind)}` : ''}`
	);

async function mark(path: string, change: Parameters<typeof markArtifact>[1]) {
	try {
		await markArtifact(path, change);
	} catch (e) {
		toast({ label: `Couldn’t save that: ${errorText(e)}`, variant: 'error' });
	}
}

const SORTS = { changed: 'Last changed', name: 'Name', size: 'Size' } as const;
type Sort = keyof typeof SORTS;

const midnight = (now: number) => new Date(now).setHours(0, 0, 0, 0);

function grouped(families: ArtifactFamily[], sort: Sort, now: number) {
	if (sort !== 'changed') {
		const list = [...families].sort((a, b) =>
			sort === 'name'
				? a.main.name.localeCompare(b.main.name)
				: b.main.size_bytes - a.main.size_bytes
		);
		return [{ id: 'all', title: `By ${SORTS[sort].toLowerCase()}`, list }];
	}
	const list = [...families].sort((a, b) => b.changedAt - a.changedAt);
	const since = midnight(now);
	return [
		{ id: 'today', title: 'Changed today', list: list.filter((f) => f.changedAt >= since) },
		{ id: 'earlier', title: 'Changed earlier', list: list.filter((f) => f.changedAt < since) },
	];
}

const PREVIEW_WIDTH = 1200;
/** The frame's own address bar, kept out of the picture. */
const FRAME_BAR = 32;

/** The page itself, small. It can't be clicked or tabbed into from here. */
function Preview({ path }: { path: string }) {
	const box = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(280);
	useEffect(() => {
		const el = box.current;
		if (!el || typeof ResizeObserver === 'undefined') return;
		const seen = new ResizeObserver(() => el.clientWidth > 0 && setWidth(el.clientWidth));
		seen.observe(el);
		return () => seen.disconnect();
	}, []);
	return (
		<div
			ref={box}
			aria-hidden
			inert
			data-preview=""
			className="relative aspect-[16/10] w-full shrink-0 overflow-hidden rounded-[var(--radius-md)] border border-border bg-[var(--bg-sunken)]"
		>
			<div
				className="pointer-events-none absolute left-0 top-0 origin-top-left"
				style={{
					width: PREVIEW_WIDTH,
					height: PREVIEW_WIDTH / 1.6 + FRAME_BAR,
					transform: `scale(${width / PREVIEW_WIDTH}) translateY(-${FRAME_BAR}px)`,
				}}
			>
				<HtmlFrame path={path} />
			</div>
		</div>
	);
}

/** Open comments on each version, by path; `undefined` when not known. */
function useOpenComments(paths: readonly string[]) {
	const query = useQuery({
		queryKey: ['gallery', 'open-comments', ...paths],
		queryFn: async () => {
			const lists = await Promise.all(
				paths.map((p) => commentList({ artifactPath: p, includeResolved: false }))
			);
			return Object.fromEntries(paths.map((p, i) => [p, lists[i]?.length ?? 0]));
		},
		staleTime: 5_000,
		retry: false,
	});
	return (path: string): string =>
		query.data
			? query.data[path]
				? `${plural(query.data[path], 'open comment')}`
				: 'No open comments'
			: query.isError
				? 'Couldn’t read its comments'
				: '';
}

function Detail({
	family,
	root,
	now,
	onChanged,
}: {
	family: ArtifactFamily;
	root: string;
	now: number;
	onChanged: () => void;
}) {
	const { main, versions } = family;
	const comments = useOpenComments(versions.map((v) => v.path));
	const mayNotWrite = useMayNot()('fs_write');
	const [making, setMaking] = useState(false);
	const other = versions[1];
	const kind = kindOf(main);
	const known = ARCHETYPES.some((a) => a.slug === kind);

	const newVersion = async () => {
		if (making || mayNotWrite) return;
		setMaking(true);
		try {
			const made = await copyAsNewVersion(
				main.path,
				nameOf(main.path),
				versions.map((v) => nameOf(v.path))
			);
			toast({ label: `Made ${nameOf(made)}, a copy of the one in use.` });
			onChanged();
		} catch (e) {
			toast({ label: `Couldn’t make a new version: ${errorText(e)}`, variant: 'error' });
		} finally {
			setMaking(false);
		}
	};

	return (
		<>
			<Preview path={main.path} />
			<div className="flex flex-col gap-1">
				<h2 className="text-base font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">
					{main.name}
				</h2>
				<p className="text-xs text-muted-foreground">Changed {onDay(family.changedAt, now)}</p>
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<PanelButton kind="outline" onClick={() => openStudio(main.path)}>
					Open
				</PanelButton>
				{other && (
					<PanelButton kind="outline" onClick={() => openStudio(main.path, other.path)}>
						Compare
					</PanelButton>
				)}
				<PanelButton
					kind="outline"
					aria-pressed={main.starred}
					aria-label={`Star ${main.name}`}
					onClick={() => void mark(main.path, { starred: !main.starred })}
				>
					<Star aria-hidden className={cn('h-4 w-4', main.starred && 'fill-current')} />
				</PanelButton>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<PanelButton kind="quiet" aria-label={`More for ${main.name}`}>
							<MoreHorizontal aria-hidden className="h-4 w-4" />
						</PanelButton>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="text-[13px]">
						<DropdownMenuItem onSelect={() => usePaneStore.getState().revealPath(main.path)}>
							Show in files
						</DropdownMenuItem>
						<DropdownMenuItem onSelect={() => void copyText(main.path)}>Copy path</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			<div className="flex flex-col gap-1.5">
				<label htmlFor="artifact-kind" className="text-xs text-muted-foreground">
					Kind
				</label>
				<select
					id="artifact-kind"
					className={cn(FIELD, 'h-8')}
					value={kind}
					onChange={(e) => void mark(main.path, { kind: e.target.value })}
				>
					{!known && <option value={kind}>{kindLabel(kind)}</option>}
					{ARCHETYPES.map((a) => (
						<option key={a.slug} value={a.slug}>
							{a.label}
						</option>
					))}
				</select>
			</div>
			<Facts
				rows={[
					['Made by', 'Not recorded'],
					['Folder', <Code key="f" text={folderOf(main.path, root)} />],
					['File', <Code key="n" text={nameOf(main.path)} />],
					['Size', sizeText(main.size_bytes)],
				]}
			/>
			<section className="flex flex-col gap-1">
				<div className="flex items-center justify-between gap-2">
					<h3 className="text-sm font-semibold text-foreground">Versions</h3>
					<PanelButton
						kind="quiet"
						disabled={making}
						aria-disabled={mayNotWrite !== null}
						title={mayNotWrite ?? undefined}
						onClick={() => void newVersion()}
					>
						<Plus aria-hidden className="mr-1.5 h-4 w-4" />
						{making ? 'Copying…' : 'New version'}
					</PanelButton>
				</div>
				<ul className="flex flex-col divide-y divide-border-soft border-t border-border-soft">
					{versions.map((v, i) => (
						<li key={v.path}>
							<button
								type="button"
								onClick={() => openStudio(v.path)}
								className="flex w-full items-center gap-2 py-2 text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
							>
								<span className="flex min-w-0 flex-1 flex-col gap-0.5">
									<span className="truncate text-[13px] text-foreground" title={v.path}>
										{nameOf(v.path)}
									</span>
									<span className="text-xs text-muted-foreground">
										{[i === 0 && versions.length > 1 && 'In use', comments(v.path)]
											.filter(Boolean)
											.join('. ')}
									</span>
								</span>
								<span className="shrink-0 text-xs text-muted-foreground">
									{ago(v.modified_at, now)}
								</span>
							</button>
						</li>
					))}
				</ul>
			</section>
		</>
	);
}

const Code = ({ text }: { text: string }) => <span className="font-mono text-xs">{text}</span>;

function KindFilter({
	counts,
	total,
	picked,
	onPick,
}: {
	counts: Map<string, number>;
	total: number;
	picked: string | null;
	onPick: (kind: string | null) => void;
}) {
	// In the wizard's order, then any other kind, then those with none.
	const order = [...ARCHETYPES.map((a) => a.slug as string)];
	const rank = (k: string) => (k === NO_KIND ? 1000 : order.includes(k) ? order.indexOf(k) : 500);
	const kinds = [...new Set([...counts.keys(), ...(picked ? [picked] : [])])].sort(
		(a, b) => rank(a) - rank(b) || a.localeCompare(b)
	);
	const chip = (kind: string | null, label: string, n: number) => (
		<button
			key={kind ?? 'all'}
			type="button"
			aria-pressed={picked === kind}
			onClick={() => onPick(kind)}
			className={cn(
				'h-7 rounded-[var(--radius-sm)] border px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring',
				picked === kind
					? 'border-[var(--edge)] bg-[var(--bg-raised)] font-medium text-foreground'
					: 'border-transparent text-muted-foreground hover:text-foreground'
			)}
		>
			{label} {n}
		</button>
	);
	return (
		<fieldset className="flex flex-wrap gap-1 self-start rounded-[var(--radius-md)] border border-[var(--edge)] p-0.5">
			<legend className="sr-only">Kind</legend>
			{chip(null, 'All', total)}
			{kinds.map((k) => chip(k, kindLabel(k), counts.get(k) ?? 0))}
		</fieldset>
	);
}

function List({
	projectId,
	projectName,
	root,
	kind,
	onKind,
}: {
	projectId: string;
	projectName: string;
	root: string;
	kind: string | null;
	onKind: (kind: string | null) => void;
}) {
	const now = useNow(30_000);
	const artifacts = useProjectArtifacts(root);
	const online = useOnline();
	const offline = isRemoteWebSession() && !online;
	const [picked, setPicked] = useState<string | null>(null);
	const [find, setFind] = useState('');
	const [starred, setStarred] = useState(false);
	const [sort, setSort] = useState<Sort>('changed');

	const families = useMemo(() => familiesOf(artifacts.rows ?? []), [artifacts.rows]);
	const counts = useMemo(() => {
		const n = new Map<string, number>();
		for (const f of families) n.set(kindOf(f.main), (n.get(kindOf(f.main)) ?? 0) + 1);
		return n;
	}, [families]);
	const wanted = find.trim().toLowerCase();
	const found = families.filter(
		(f) =>
			(!kind || kindOf(f.main) === kind) &&
			(!starred || f.main.starred) &&
			(!wanted ||
				f.versions.some((v) =>
					`${v.name} ${folderIn(pathKey(v.path), pathKey(root))} ${nameOf(v.path)} ${kindLabel(kindOf(v))}`
						.toLowerCase()
						.includes(wanted)
				))
	);
	// Any version keeps it picked: "Use this version" swaps their names.
	const family = families.find((f) => f.versions.some((v) => v.path === picked)) ?? null;
	const clear = () => {
		setFind('');
		setStarred(false);
		onKind(null);
	};

	const openFolder = async () => {
		try {
			const dir = await openDialog({ directory: true, multiple: false });
			if (typeof dir === 'string' && dir) await openArtifactGrid(projectId, dir);
		} catch (e) {
			toast({ label: `Couldn’t open a folder: ${errorText(e)}`, variant: 'error' });
		}
	};

	const gaps = artifacts.gaps && gapsText(artifacts.gaps);
	const ready = artifacts.state === 'ready';
	return (
		<ListPage
			testId="gallery"
			title="Artifacts"
			lede="Pages and documents your agents made in this project."
			actions={
				<>
					<PanelButton kind="outline" onClick={() => void openFolder()}>
						<FolderOpen aria-hidden className="mr-1.5 h-4 w-4" />
						Open a folder
					</PanelButton>
					<PanelButton kind="primary" onClick={() => newArtifact(kind ?? undefined)}>
						<Plus aria-hidden className="mr-1.5 h-4 w-4" />
						New artifact
					</PanelButton>
				</>
			}
			detailKey={family?.main.path ?? null}
			onCloseDetail={() => setPicked(null)}
			detail={
				family && (
					<Detail
						key={family.main.path}
						family={family}
						root={root}
						now={now}
						onChanged={artifacts.retry}
					/>
				)
			}
		>
			{families.length > 0 && (
				<div className="flex flex-col gap-3">
					<div className="flex flex-wrap gap-2">
						<input
							type="search"
							aria-label="Find an artifact"
							placeholder="Find by name, folder or kind"
							className={cn(FIELD, 'h-8 min-w-40 flex-1')}
							value={find}
							onChange={(e) => setFind(e.target.value)}
						/>
						<PanelButton kind="outline" aria-pressed={starred} onClick={() => setStarred(!starred)}>
							<Star aria-hidden className={cn('mr-1.5 h-4 w-4', starred && 'fill-current')} />
							Starred
						</PanelButton>
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<PanelButton kind="outline" aria-label={`Sort by: ${SORTS[sort]}`}>
									{SORTS[sort]}
									<ChevronDown aria-hidden className="ml-1.5 h-4 w-4" />
								</PanelButton>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="text-[13px]">
								<DropdownMenuRadioGroup value={sort} onValueChange={(v) => setSort(v as Sort)}>
									{Object.entries(SORTS).map(([value, label]) => (
										<DropdownMenuRadioItem key={value} value={value}>
											{label}
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
					<KindFilter counts={counts} total={families.length} picked={kind} onPick={onKind} />
				</div>
			)}

			{offline ? (
				<Offline>
					{ready
						? 'This is the list from before. Pages open when you’re back.'
						: 'Artifacts show here when you’re back.'}
				</Offline>
			) : (
				artifacts.problem && (
					<CouldNotRead
						what={
							ready ? 'Couldn’t look for new artifacts' : 'Couldn’t read this project’s artifacts'
						}
						why={artifacts.problem}
						readAt={ready ? artifacts.readAt : undefined}
						now={now}
						onRetry={artifacts.retry}
					/>
				)
			)}
			{gaps && !artifacts.problem && (
				<Notice tone="plain" title={gaps.what}>
					{gaps.why}
				</Notice>
			)}

			{artifacts.state === 'loading' && !offline && <Reading what="this project’s files" />}
			{ready && families.length === 0 && (
				<Empty
					title={gaps ? 'None were found where Ikenga could look' : 'Nothing built yet'}
					action={
						<PanelButton kind="outline" onClick={() => newArtifact()}>
							New artifact
						</PanelButton>
					}
				>
					Ask an agent for a dashboard, a one-pager or slides. What it makes shows up here, and you
					can comment on it while it works.
				</Empty>
			)}
			{families.length > 0 && found.length === 0 && (
				<Empty
					title={
						wanted
							? `Nothing matches “${find.trim()}”`
							: starred
								? 'Nothing starred here'
								: `No ${kindLabel(kind ?? NO_KIND).toLowerCase()} artifacts`
					}
					action={
						<PanelButton kind="outline" onClick={clear}>
							Show all
						</PanelButton>
					}
				>
					Looked in {plural(families.length, 'artifact')} in {projectName}.
				</Empty>
			)}
			{grouped(found, sort, now).map(
				(g) =>
					g.list.length > 0 && (
						<Group key={g.id} id={g.id} title={g.title} aside={g.list.length}>
							{g.list.map((f) => (
								<ItemRow
									key={f.main.path}
									id={f.main.path}
									mark={<KindGlyph kind={kindOf(f.main)} />}
									title={f.main.name}
									detail={[
										kindLabel(kindOf(f.main)),
										folderOf(f.main.path, root),
										f.versions.length > 1 && plural(f.versions.length, 'version'),
									]
										.filter(Boolean)
										.join(' · ')}
									aside={sort === 'size' ? sizeText(f.main.size_bytes) : ago(f.changedAt, now)}
									selected={f === family}
									onOpen={() => setPicked(f.main.path)}
									action={
										<PanelButton
											kind="quiet"
											aria-pressed={f.main.starred}
											aria-label={`Star ${f.main.name}`}
											onClick={() => void mark(f.main.path, { starred: !f.main.starred })}
										>
											<Star
												aria-hidden
												className={cn('h-4 w-4', f.main.starred && 'fill-current text-foreground')}
											/>
										</PanelButton>
									}
								/>
							))}
						</Group>
					)
			)}
		</ListPage>
	);
}

/** `kind`: the filter it opens with, from a link. */
export function Gallery({ kind: first = null }: { kind?: string | null }) {
	const project = useShellStore((s) => s.projects.find((p) => p.id === s.activeProjectId) ?? null);
	const [kind, setKind] = useState(first);
	if (!project?.root_path) {
		return (
			<ListPage
				testId="gallery"
				title="Artifacts"
				lede="Pages and documents your agents made in this project."
				detail={null}
				detailKey={null}
				onCloseDetail={() => {}}
			>
				<Empty
					title={project ? 'This project has no folder' : 'No project is open'}
					action={
						<PanelButton kind="outline" onClick={() => go('/settings/projects')}>
							Open project settings
						</PanelButton>
					}
				>
					Artifacts are files in a project’s folder. {project ? 'Choose one' : 'Open a project'} to
					see them here.
				</Empty>
			</ListPage>
		);
	}
	return (
		<List
			key={project.id}
			projectId={project.id}
			projectName={project.display_name}
			root={project.root_path}
			kind={kind}
			onKind={setKind}
		/>
	);
}
