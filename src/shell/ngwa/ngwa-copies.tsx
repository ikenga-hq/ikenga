// Two copies of one thing, side by side: which lines differ, and what should
// happen. Replacing or removing one deletes it at once, so both go through
// the confirmation that says so.

import type { NgwaItem } from '@ikenga/contract';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { cn } from '@/components/ui/utils';
import type { EquipRow } from '@/lib/ngwa/equipment';
import { copiesKey, useKeptCopies } from '@/lib/ngwa/kept-copies';
import type { CopyChoices } from '@/lib/ngwa/use-ngwa-actions';
import { claudeConfigLoad, claudeConfigReadFile } from '@/lib/tauri-cmd';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { primitiveFile } from './item-sections';
import { FOCUS, Note } from './ngwa-page';
import { errText } from './ngwa-scope-model';
import { ChoiceCard } from './sheet-frame';

export interface SideLine {
	/** Line number in its own file; null where this side has nothing. */
	n: number | null;
	text: string;
	changed: boolean;
}

/** The two files as rows that line up. `changed` rows differ. */
export function alignLines(
	parts: ReadonlyArray<{ value: string; added?: boolean; removed?: boolean }>
): { left: SideLine[]; right: SideLine[]; differ: number } {
	const left: SideLine[] = [];
	const right: SideLine[] = [];
	let ln = 0;
	let rn = 0;
	let differ = 0;
	const split = (v: string) => (v.endsWith('\n') ? v.slice(0, -1) : v).split('\n');
	const pad = () => {
		while (left.length < right.length) left.push({ n: null, text: '', changed: true });
		while (right.length < left.length) right.push({ n: null, text: '', changed: true });
	};
	for (const p of parts) {
		const lines = split(p.value);
		if (p.removed) {
			// What replaces it, if anything, comes next and sits beside it.
			pad();
			for (const text of lines) left.push({ n: ++ln, text, changed: true });
			differ += lines.length;
		} else if (p.added) {
			for (const text of lines) right.push({ n: ++rn, text, changed: true });
			// A replaced line is one difference, not two.
			differ += Math.max(0, right.length - left.length);
		} else {
			pad();
			for (const text of lines) {
				left.push({ n: ++ln, text, changed: false });
				right.push({ n: ++rn, text, changed: false });
			}
		}
	}
	pad();
	return { left, right, differ };
}

const dirOf = (file: string) => file.replace(/[\\/][^\\/]*$/, '');
const underDir = (dir: string, path: string) =>
	path.replace(/\\/g, '/').startsWith(`${dir.replace(/\\/g, '/')}/`)
		? path.slice(dir.length + 1).replace(/\\/g, '/')
		: null;

/** A skill is a folder; everything else is its one file. */
function useFiles(item: NgwaItem | null, root: string | null) {
	const main = item ? primitiveFile(item) : null;
	const isSkill = item?.kind === 'skill';
	const config = useQuery({
		queryKey: ['ngwa', 'copies', 'config', root],
		queryFn: () => claudeConfigLoad(root ? [root] : []),
		enabled: isSkill && main !== null,
		staleTime: 10_000,
		retry: false,
	});
	const dir = main ? dirOf(main) : null;
	const files = useMemo(() => {
		if (!main || !dir) return new Map<string, string>();
		const name = main.slice(dir.length + 1);
		const out = new Map([[isSkill ? 'SKILL.md' : name, main]]);
		if (!isSkill) return out;
		const skill = config.data?.skills.find((s) => dirOf(s.path) === dir || s.dirPath === dir);
		for (const f of skill?.supportingFiles ?? []) {
			const rel = underDir(skill?.dirPath ?? dir, f.path);
			if (rel) out.set(rel, f.path);
		}
		return out;
	}, [main, dir, isSkill, config.data]);
	return { files, dir: isSkill ? dir : main, listError: config.error, listing: config.isLoading };
}

type Pick = 'keep' | 'project' | 'personal';

export function NgwaCopies({
	row,
	choices,
	nameOf,
}: {
	row: EquipRow;
	choices: CopyChoices | null;
	nameOf: (id: string) => string;
}) {
	const personal = row.copies.find((c) => c.scope.kind === 'personal') ?? null;
	const other = row.copies.find((c) => c.scope.kind === 'project') ?? null;
	const projectId = other?.scope.kind === 'project' ? other.scope.project_id : null;
	const project = projectId ? nameOf(projectId) : 'the project';
	const otherFile = other ? primitiveFile(other) : null;
	const root = otherFile ? otherFile.replace(/[\\/]\.claude[\\/].*$/, '') : null;
	const left = useFiles(personal, null);
	const right = useFiles(other, root);
	const names = useMemo(
		() => [...new Set([...left.files.keys(), ...right.files.keys()])],
		[left.files, right.files]
	);
	const [open, setOpen] = useState<string | null>(null);
	const [pick, setPick] = useState<Pick>('keep');
	const keep = useKeptCopies((s) => s.keep);

	const pairs = useQueries({
		queries: names.map((n) => ({
			queryKey: ['ngwa', 'copies', 'diff', left.files.get(n) ?? null, right.files.get(n) ?? null],
			queryFn: async () => {
				const read = async (p: string | undefined) => (p ? await claudeConfigReadFile(p) : null);
				const [a, b] = await Promise.all([read(left.files.get(n)), read(right.files.get(n))]);
				if (a === null || b === null)
					return { only: a === null ? 'right' : 'left', rows: null } as const;
				const { diffLines } = await import('diff');
				return { only: null, rows: alignLines(diffLines(a, b)) } as const;
			},
			staleTime: 0,
			retry: false,
		})),
	});
	const state = (i: number) => {
		const q = pairs[i];
		if (!q || q.isLoading) return '…';
		if (q.error) return 'can’t be read';
		if (q.data?.only) return 'one copy only';
		const d = q.data?.rows?.differ ?? 0;
		return d === 0 ? 'the same' : `${d} ${d === 1 ? 'line' : 'lines'}`;
	};
	const different = pairs.filter((q) => q.data?.only || (q.data?.rows?.differ ?? 0) > 0).length;
	const current = open && names.includes(open) ? open : names[0];
	const shown = pairs[names.indexOf(current ?? '')];

	const conflict = row.pair;
	const kept = useKeptCopies((k) => conflict !== null && k.kept.includes(copiesKey(conflict)));

	if (!personal || !other) {
		return <p className="text-muted-foreground">There is no second copy to compare it with.</p>;
	}
	// The same version twice tells nobody anything.
	const v = (i: NgwaItem) =>
		i.version && personal.version !== other.version ? `, ${i.version},` : '';
	const act =
		pick === 'project' ? choices?.useProject : pick === 'personal' ? choices?.usePersonal : null;

	return (
		<div className="flex flex-col gap-5">
			<section aria-labelledby="copies-pick" className="flex flex-col gap-3">
				<h2 id="copies-pick" className="text-sm font-semibold">
					What should happen?
				</h2>
				<div className="flex flex-wrap gap-3">
					<ChoiceCard
						name="copies"
						checked={pick === 'keep'}
						title="Keep both"
						detail={`${project} uses its own. Every other project uses yours.`}
						onChoose={() => setPick('keep')}
					/>
					<ChoiceCard
						name="copies"
						checked={pick === 'project'}
						title={`Use ${project}’s copy everywhere`}
						detail={`It replaces your personal copy${v(personal).replace(/,$/, '')}.`}
						onChoose={() => setPick('project')}
					/>
					<ChoiceCard
						name="copies"
						checked={pick === 'personal'}
						title="Use my personal copy everywhere"
						detail={`${project}’s copy${v(other)} is removed.`}
						onChoose={() => setPick('personal')}
					/>
				</div>
				{pick !== 'keep' && (
					<Note tone="waiting" title="You can’t undo this">
						{pick === 'project' ? 'Your personal copy' : `${project}’s copy`} is deleted at once.
					</Note>
				)}
				<div className="flex flex-wrap items-center gap-2">
					{pick === 'keep' ? (
						<PanelButton
							kind="primary"
							disabled={!conflict || kept}
							onClick={() => conflict && keep(copiesKey(conflict))}
						>
							{kept ? 'You are keeping both' : 'Keep both'}
						</PanelButton>
					) : (
						<PanelButton
							kind="primary"
							data-copies-go={pick}
							disabled={!act || act.disabledReason !== undefined}
							onClick={() => act?.run()}
						>
							{pick === 'project' ? 'Replace my copy…' : `Remove ${project}’s copy…`}
						</PanelButton>
					)}
					{act?.disabledReason && (
						<span className="text-xs text-muted-foreground">{act.disabledReason}.</span>
					)}
				</div>
			</section>

			<section aria-labelledby="copies-diff" className="flex min-w-0 flex-col gap-3">
				<div className="flex flex-wrap items-baseline justify-between gap-2">
					<h2 id="copies-diff" className="text-sm font-semibold">
						What is different
					</h2>
					<span className="text-xs text-muted-foreground" data-copies-count>
						{left.listing || right.listing || pairs.some((q) => q.isLoading)
							? 'Comparing…'
							: `${different} of ${names.length} ${names.length === 1 ? 'file' : 'files'} ${different === 1 ? 'differs' : 'differ'}`}
					</span>
				</div>
				{(left.listError || right.listError) && (
					<Note title="There may be more files">
						Only the main file is compared. The rest couldn’t be listed:{' '}
						{errText(left.listError ?? right.listError)}
					</Note>
				)}
				{names.length > 1 && (
					<fieldset className="m-0 flex flex-wrap gap-1 border-0 p-0">
						<legend className="sr-only">File</legend>
						{names.map((n, i) => (
							<button
								key={n}
								type="button"
								aria-pressed={n === current}
								onClick={() => setOpen(n)}
								className={cn(
									'h-8 rounded-[var(--radius-sm)] border px-2.5 text-[13px]',
									FOCUS,
									n === current
										? 'border-[var(--edge)] bg-[var(--bg-raised)]'
										: 'border-transparent text-muted-foreground hover:text-foreground'
								)}
							>
								{n}, {state(i)}
							</button>
						))}
					</fieldset>
				)}
				{shown?.error ? (
					<Note tone="danger" title="Couldn’t compare them">
						{errText(shown.error)}
					</Note>
				) : shown?.data?.only ? (
					<p className="text-muted-foreground">
						Only {shown.data.only === 'left' ? 'your personal copy' : `${project}’s copy`} has this
						file.
					</p>
				) : shown?.data?.rows ? (
					<>
						<div className="grid grid-cols-1 gap-4 @min-[52rem]/ngwa:grid-cols-2">
							<Half
								title="Your personal copy"
								version={personal.version}
								path={left.dir}
								lines={shown.data.rows.left}
								sign="-"
							/>
							<Half
								title={`${project}’s copy`}
								version={other.version}
								path={right.dir}
								lines={shown.data.rows.right}
								sign="+"
							/>
						</div>
						<p className="text-xs text-muted-foreground">
							A minus is only in your personal copy. A plus is only in {project}’s copy.
						</p>
					</>
				) : (
					<p role="status" className="text-muted-foreground">
						Comparing…
					</p>
				)}
			</section>
		</div>
	);
}

function Half({
	title,
	version,
	path,
	lines,
	sign,
}: {
	title: string;
	version: string | null;
	path: string | null;
	lines: SideLine[];
	sign: '-' | '+';
}) {
	const minus = sign === '-';
	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div>
				<h3 className="text-[13px] font-semibold">
					{title}
					{version && <span className="font-normal text-muted-foreground">, {version}</span>}
				</h3>
				<code
					className="block truncate font-mono text-xs text-muted-foreground"
					title={path ?? undefined}
				>
					{path}
				</code>
			</div>
			<section
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to be reachable to scroll it from the keyboard
				tabIndex={0}
				aria-label={title}
				className={cn(
					'max-h-[60vh] overflow-auto whitespace-pre rounded-[var(--radius-sm)] border border-border bg-[var(--bg-surface)] py-2 font-mono text-xs leading-5',
					FOCUS
				)}
			>
				{lines.map((l, i) => (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity but their place
						key={i}
						className={cn(
							'flex min-w-max pr-3',
							l.changed &&
								l.n !== null &&
								(minus ? 'bg-[var(--danger-wash)]' : 'bg-[var(--live-wash)]')
						)}
					>
						<span className="w-10 flex-none select-none pr-2 text-right text-muted-foreground">
							{l.n ?? ''}
						</span>
						<span
							className={cn(
								'w-4 flex-none',
								minus ? 'text-[var(--danger-text)]' : 'text-[var(--live-text)]'
							)}
						>
							{l.changed && l.n !== null ? sign : ''}
						</span>
						<span>{l.text || ' '}</span>
					</span>
				))}
			</section>
		</div>
	);
}
