// "Inside files": the lines that hold the text, by file. The host ends it after 5
// seconds or 1,000 lines, and leaves some files out; all of that is said here.

import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FileName } from '@/components/ui/file-name';
import { ListRow } from '@/components/ui/list-row';
import { PanelButton } from '@/components/ui/panel-button';
import { usePaneStore } from '@/lib/panes/pane-store';
import { useFilesStore } from '@/lib/shell/files-store';
import { useFindStore } from '@/lib/shell/find-store';
import { fsSearchText, type TextLine, type TextSearchResult } from '@/lib/tauri-cmd';
import { fileName } from '@/shell/search/match';
import { errorMessageOf, SectionErrorRow } from './section-error-row';
import { inTree, partsUnder } from './sections/tree-paths';

/** How many show the results of a search now. */
let shown = 0;

function useInside(folders: readonly string[]) {
	const { text, skipped } = useFindStore();
	const showHidden = useFilesStore((s) => s.showHidden) || skipped;
	const showIgnored = useFilesStore((s) => s.showIgnored) || skipped;
	const search = useQuery({
		queryKey: ['fs', 'search-text', folders, text, showHidden, showIgnored],
		queryFn: () => fsSearchText(folders, text, showHidden, showIgnored),
		staleTime: 5_000,
		// The lines of other people's files needn't stay in memory.
		gcTime: 60_000,
		refetchOnWindowFocus: false,
		retry: false,
	});
	// Left while it runs, it would go on for nothing. A newer one ends it by itself.
	const running = useRef(false);
	running.current = search.isFetching;
	useEffect(() => {
		shown++;
		return () => {
			shown--;
			setTimeout(() => {
				if (shown === 0 && running.current) void fsSearchText([], '', false, false).catch(() => {});
			}, 0);
		};
	}, []);
	return search;
}

const plural = (n: number, one: string, many = `${one}s`) =>
	`${n.toLocaleString()} ${n === 1 ? one : many}`;

function countWords(r: TextSearchResult, text: string): string {
	if (r.files.length === 0) {
		return r.stopped ? `Nothing with “${text}” yet.` : `No file has “${text}” in it.`;
	}
	const lines = r.files.reduce((n, f) => n + f.lines.length, 0);
	const more = r.stopped !== null || r.files.some((f) => f.more);
	return `${more ? 'At least ' : ''}${plural(lines, 'line')} in ${plural(r.files.length, 'file')}.`;
}

/** What the search didn't get to. */
function leftOut(r: TextSearchResult): string | null {
	const { big, binary, unread } = r.skipped;
	const parts = [
		big > 0 && `${plural(big, 'file')} over 1 MB`,
		binary > 0 && `${plural(binary, 'file')} that ${binary === 1 ? 'isn’t' : 'aren’t'} text`,
		unread > 0 && `${plural(unread, 'file')} that couldn’t be read`,
	].filter((p) => p !== false);
	if (parts.length === 0) return null;
	const last = parts.pop();
	return `Not looked in: ${parts.length > 0 ? `${parts.join(', ')} and ${last}` : last}.`;
}

function problemWords(said: string): string {
	if (said.includes('busy')) return 'Too many searches are running. Try again in a moment.';
	if (said.includes('newer search')) return 'A search in another window took its place.';
	return said;
}

export function FoundInside({ folders }: { folders: string[] }) {
	const text = useFindStore((s) => s.text);
	const within = useFindStore((s) => s.within);
	const search = useInside(folders);
	const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
	const r = search.data;

	if (search.isError && !r) {
		return (
			<SectionErrorRow
				message="Couldn’t look inside files"
				detail={problemWords(errorMessageOf(search.error))}
				onRetry={() => void search.refetch()}
				actionLabel="Try again"
			/>
		);
	}
	const out = r && leftOut(r);
	return (
		<div className="py-1">
			<p role="status" className="m-0 px-2.5 py-1.5 text-xs text-muted-foreground">
				{!r ? 'Looking inside files…' : countWords(r, text)}
				{r?.stopped === 'time' &&
					` Stopped after 5 seconds.${within ? '' : ' To see the rest, look in one folder: right-click it in Files.'}`}
				{r?.stopped === 'lines' && ' Type more to narrow it.'}
			</p>
			{r?.files.map((f) => {
				const root = folders.find((d) => partsUnder(d, f.path)) ?? '';
				const path = inTree(root, f.path)?.path ?? f.path;
				const where = partsUnder(root, f.path)?.slice(0, -1).join('/');
				const open = !closed.has(path);
				return (
					<div key={path}>
						<ListRow
							size="sm"
							data-depth={0}
							aria-expanded={open}
							title={path}
							onActivate={() =>
								setClosed((was) => {
									const now = new Set(was);
									if (!now.delete(path)) now.add(path);
									return now;
								})
							}
							className="gap-1.5 px-2 py-[5px] text-[13px] text-foreground"
						>
							{open ? (
								<ChevronDown aria-hidden className="size-3 shrink-0" />
							) : (
								<ChevronRight aria-hidden className="size-3 shrink-0" />
							)}
							<FileName name={fileName(path)} className="max-w-[65%] shrink-0" />
							<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{where}</span>
							<span className="shrink-0 text-xs tabular-nums text-muted-foreground">
								{f.lines.length}
								{f.more && '+'}
								<span className="sr-only"> lines</span>
							</span>
						</ListRow>
						{open && f.lines.map((l) => <LineRow key={l.n} path={path} line={l} />)}
					</div>
				);
			})}
			{(out || (r && r.unopened.length > 0)) && (
				<div className="flex flex-col gap-1 px-2.5 py-2 text-xs text-muted-foreground">
					{out && <p className="m-0">{out}</p>}
					{r?.unopened.map((d) => (
						<p key={d} className="m-0 [overflow-wrap:anywhere]">
							Couldn’t open {fileName(d) || d}.
						</p>
					))}
				</div>
			)}
		</div>
	);
}

/** The end of what stands before the match: in a narrow list the match has to be
 *  seen. Cut between letters, as people take them. */
function lastFew(before: string, most = 14): string {
	const letters =
		'Segmenter' in Intl
			? [...new Intl.Segmenter().segment(before)].map((s) => s.segment)
			: Array.from(before);
	return letters.length <= most ? before : `…${letters.slice(-most).join('')}`;
}

function LineRow({ path, line }: { path: string; line: TextLine }) {
	const whole = `${line.before}${line.hit}${line.after}`;
	return (
		<ListRow
			size="sm"
			data-depth={1}
			data-find-line=""
			title={whole}
			aria-label={`Line ${line.n}: ${whole}`}
			onActivate={() => {
				const { focusedId, addTab } = usePaneStore.getState();
				addTab(focusedId, { kind: 'artifact', path, line: line.n });
			}}
			className="gap-2 py-[3px] pl-[26px] pr-2 font-mono text-xs text-foreground"
		>
			<span className="shrink-0 tabular-nums text-muted-foreground">{line.n}</span>
			<span className="min-w-0 truncate whitespace-pre">
				{lastFew(line.before)}
				<mark className="rounded-[2px] bg-[var(--achievement-wash)] text-[var(--achievement-text)]">
					{line.hit}
				</mark>
				{line.after}
			</span>
		</ListRow>
	);
}

/** No name matches: whether the text is in a file, and the way there. */
export function LookInside({ folders }: { folders: string[] }) {
	const lookInside = useFindStore((s) => s.lookInside);
	const { data: r } = useInside(folders);
	if (!r || r.files.length === 0) return null;
	const n = plural(r.files.length, 'file');
	return (
		<div className="flex flex-col items-start gap-2 px-2.5 pb-3 text-[13px]">
			<p role="status" className="m-0 text-muted-foreground">
				It appears inside {r.stopped ? `at least ${n}` : n}.
			</p>
			<PanelButton kind="outline" onClick={lookInside}>
				Look inside files
			</PanelButton>
		</div>
	);
}
