// Version strip — horizontal row of sibling files below the loupe
// preview. Built by `fsList(parentDir)` (sibling pattern matches) +
// `fsList(./<basename>/)` (older variant-in-subfolder convention).
//
// No git plumbing, no DB versioning. The filesystem is the version
// store, per locked decision D5 in the unified plan.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { pathKey, splitPath } from '@/lib/paths/spelling';
import { commentList, type FileEntry, fsList, fsRead, fsWriteNew } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { errorText, plural } from '@/lib/work-lists/words';
import { interruptedSwap } from './versions-swap';

/** Pure: given an artifact path and the file lists at its parent dir +
 *  variant subdir, return the ordered version set with the canonical
 *  pinned first. The opened path may itself be a variant — the canonical
 *  is recovered by stripping a trailing version suffix and checking the
 *  parent for `<stem><ext>`. */
export interface VersionEntry {
	path: string;
	name: string;
	isCanonical: boolean;
	modifiedMs: number;
	size: number;
}

/** Strip a trailing `-vN`, `_N`, or `-vN-descriptor` from a basename
 *  (without extension) to recover the version family's stem. Pure. */
export function versionStem(basenameNoExt: string): string {
	// `-v2`, `-v10`, `_3` — optionally followed by a `-descriptor` tail.
	const re = /^(.+?)[-_](?:v?\d+)(?:-[A-Za-z0-9_.-]+)?$/i;
	const m = re.exec(basenameNoExt);
	return m ? m[1] : basenameNoExt;
}

/** True when `candidate` is in the same version family as `stem`.
 *  Either the bare stem (canonical) or `<stem>(-vN | _N)(-descriptor)?`. */
function isFamilyMember(candidate: string, stem: string): boolean {
	if (candidate === stem) return true;
	if (!candidate.startsWith(stem)) return false;
	const rest = candidate.slice(stem.length);
	return /^[-_]v?\d+(-[A-Za-z0-9_.-]+)?$/i.test(rest);
}

export function computeVersions(
	openedPath: string,
	parentEntries: FileEntry[],
	variantSubEntries: FileEntry[]
): VersionEntry[] {
	const openedKey = pathKey(openedPath);
	const { dir: parentDir, name: openedName } = splitPath(openedKey);
	const dot = openedName.lastIndexOf('.');
	const openedBase = dot > 0 ? openedName.slice(0, dot) : openedName;
	const extension = dot > 0 ? openedName.slice(dot) : '';

	// Recover the canonical: <stem><ext> if it exists in the parent dir,
	// else the opened path itself is treated as canonical.
	const stem = versionStem(openedBase);
	const stemPath = `${parentDir}/${stem}${extension}`;
	const stemEntry = parentEntries.find((e) => !e.isDir && pathKey(e.path) === stemPath);
	const canonicalPath = stemEntry ? stemEntry.path : openedPath;
	const canonicalName = stemEntry ? `${stem}${extension}` : openedName;
	const canonicalEntry =
		stemEntry ?? parentEntries.find((e) => !e.isDir && pathKey(e.path) === openedKey);

	const out: VersionEntry[] = [];
	const seen = new Set<string>();

	out.push({
		path: canonicalPath,
		name: canonicalName,
		isCanonical: true,
		modifiedMs: canonicalEntry?.modifiedMs ?? 0,
		size: canonicalEntry?.size ?? 0,
	});
	seen.add(pathKey(canonicalPath));

	// Siblings in the same dir whose name is in the family. Same extension
	// required so `foo.html` doesn't pull in `foo-v2.md`.
	for (const e of parentEntries) {
		if (e.isDir) continue;
		if (seen.has(pathKey(e.path))) continue;
		if (extension && !e.name.endsWith(extension)) continue;
		const eDot = e.name.lastIndexOf('.');
		const eBase = eDot > 0 ? e.name.slice(0, eDot) : e.name;
		if (!isFamilyMember(eBase, stem)) continue;
		out.push({
			path: e.path,
			name: e.name,
			isCanonical: false,
			modifiedMs: e.modifiedMs,
			size: e.size,
		});
		seen.add(pathKey(e.path));
	}

	// Legacy convention: `<basename>/<variant>.html` next to the canonical.
	// Walked unconditionally — the variant subdir is named after the stem
	// so anything inside is presumed to belong.
	for (const e of variantSubEntries) {
		if (e.isDir) continue;
		if (seen.has(pathKey(e.path))) continue;
		if (extension && !e.name.endsWith(extension)) continue;
		out.push({
			path: e.path,
			name: e.name,
			isCanonical: false,
			modifiedMs: e.modifiedMs,
			size: e.size,
		});
		seen.add(pathKey(e.path));
	}

	// Variants sorted most-recently-modified first; canonical pinned at index 0.
	const head = out[0];
	const tail = out.slice(1).sort((a, b) => b.modifiedMs - a.modifiedMs);
	return [head, ...tail];
}

/** Next free variant name for `<basename>-vN<ext>`. Pure for testability.
 *  `_N` and `-vN-descriptor` suffixes on the input are stripped so we
 *  always count against the bare family. */
export function nextVariantName(
	canonicalName: string,
	existingNames: ReadonlyArray<string>
): string {
	const dot = canonicalName.lastIndexOf('.');
	const basename = dot > 0 ? canonicalName.slice(0, dot) : canonicalName;
	const extension = dot > 0 ? canonicalName.slice(dot) : '';
	const family = versionStem(basename);
	const taken = new Set(existingNames);
	let n = 2;
	while (taken.has(`${family}-v${n}${extension}`)) n += 1;
	return `${family}-v${n}${extension}`;
}

/** Copy the file at `path` to the next free version name beside it. A name taken
 *  meanwhile is passed over, never replaced. Returns the new file's path. */
export async function copyAsNewVersion(
	path: string,
	canonicalName: string,
	existingNames: readonly string[]
): Promise<string> {
	const { dir, sep } = splitPath(path);
	const { bytes } = await fsRead(path);
	const taken = [...existingNames];
	for (let tries = 0; tries < 50; tries++) {
		const name = nextVariantName(canonicalName, taken);
		const target = `${dir}${sep}${name}`;
		try {
			await fsWriteNew(target, new Uint8Array(bytes));
			return target;
		} catch (e) {
			if (!(e instanceof Error ? e.message : String(e)).includes('already exists')) throw e;
			taken.push(name);
		}
	}
	throw new Error('No free version name was found.');
}

/** Every version of the page at `path`, and how many open comments each has. */
export function useVersions(path: string) {
	const { dir: parentDir, sep, name: openedName } = splitPath(path);
	const dot = openedName.lastIndexOf('.');
	const extension = dot > 0 ? openedName.slice(dot) : '';
	// Opening `foo-v2.html` still finds what is in `foo/`.
	const stem = versionStem(dot > 0 ? openedName.slice(0, dot) : openedName);
	const variantSubDir = `${parentDir}${sep}${stem}`;
	const qc = useQueryClient();

	const parentQuery = useQuery({
		queryKey: ['artifact-studio', 'versions', 'parent', parentDir],
		queryFn: () => fsList(parentDir),
		staleTime: 2_000,
		refetchInterval: 15_000,
		retry: false,
	});
	const variantQuery = useQuery({
		queryKey: ['artifact-studio', 'versions', 'inside', variantSubDir],
		// Most pages have no such folder.
		queryFn: () => fsList(variantSubDir).catch(() => [] as FileEntry[]),
		staleTime: 2_000,
	});
	const versions = useMemo(
		() => computeVersions(path, parentQuery.data ?? [], variantQuery.data ?? []),
		[path, parentQuery.data, variantQuery.data]
	);
	const openComments = useQuery({
		queryKey: ['artifact-studio', 'versions', 'comments', ...versions.map((v) => v.path)],
		queryFn: async () => {
			const lists = await Promise.all(
				versions.map((v) => commentList({ artifactPath: v.path, includeResolved: false }))
			);
			return Object.fromEntries(versions.map((v, i) => [v.path, lists[i]?.length ?? 0]));
		},
		staleTime: 2_000,
		retry: false,
	});
	return {
		versions,
		/** Read at least once: until then `versions` is only the open file. */
		known: parentQuery.data !== undefined,
		problem: parentQuery.isError ? errorText(parentQuery.error) : null,
		openComments: openComments.data,
		canonicalName: `${stem}${extension}`,
		interrupted: interruptedSwap(parentQuery.data ?? [], `${stem}${extension}`, Date.now()),
		refresh: () => void qc.invalidateQueries({ queryKey: ['artifact-studio', 'versions'] }),
	};
}

export const withoutEnding = (name: string) => name.replace(/\.html?$/i, '');

export function VersionStrip({
	path,
	found,
	mayNotWrite,
	onPick,
}: {
	path: string;
	found: ReturnType<typeof useVersions>;
	/** Why a new one can't be made here, or null. */
	mayNotWrite: string | null;
	onPick: (path: string) => void;
}) {
	const { versions, known, problem, openComments, canonicalName } = found;
	const [making, setMaking] = useState(false);
	const onNew = async () => {
		if (making || mayNotWrite) return;
		setMaking(true);
		try {
			onPick(
				await copyAsNewVersion(
					path,
					canonicalName,
					versions.map((v) => v.name)
				)
			);
		} catch (e) {
			toast({ label: `Couldn’t make a new version: ${errorText(e)}`, variant: 'error' });
		} finally {
			setMaking(false);
		}
	};
	const open = pathKey(path);
	return (
		<div className="flex shrink-0 items-center gap-3 border-t border-border px-3 py-2">
			<span className="shrink-0 text-xs text-muted-foreground">Versions</span>
			{problem && !known ? (
				<span role="alert" className="min-w-0 flex-1 truncate text-[13px] text-foreground">
					Couldn’t look for other versions: {problem}
				</span>
			) : (
				<fieldset className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto p-0.5">
					<legend className="sr-only">Versions of this page</legend>
					{versions.map((v) => {
						const n = openComments?.[v.path] ?? 0;
						const current = pathKey(v.path) === open;
						const more = [
							known && v.isCanonical && versions.length > 1 && 'in use',
							n > 0 && plural(n, 'comment'),
						].filter(Boolean);
						return (
							<button
								key={v.path}
								type="button"
								aria-pressed={current}
								title={v.path}
								onClick={() => !current && onPick(v.path)}
								className={cn(
									'h-7 shrink-0 rounded-[var(--radius-sm)] border px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring',
									current
										? 'border-[var(--edge)] bg-[var(--bg-raised)] font-medium text-foreground'
										: 'border-transparent text-muted-foreground hover:text-foreground'
								)}
							>
								{[withoutEnding(v.name), ...more].join(', ')}
							</button>
						);
					})}
				</fieldset>
			)}
			<PanelButton
				kind="quiet"
				disabled={making}
				aria-disabled={mayNotWrite !== null}
				title={mayNotWrite ?? 'A copy of this page as it is saved'}
				onClick={() => void onNew()}
			>
				<Plus aria-hidden className="mr-1.5 h-4 w-4" />
				{making ? 'Copying…' : 'New version'}
			</PanelButton>
		</div>
	);
}
