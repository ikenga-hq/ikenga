// What an edit left of a file against what is there now. The file is only looked at when a person
// asks, and only read.

import { useQuery } from '@tanstack/react-query';

import { FolderRefused, isFolderRefusal } from '@/components/folder-refused';
import { splitPath } from '@/lib/paths/spelling';
import { queryKeys } from '@/lib/query-keys';
import { fsStat, type ReplayAfter } from '@/lib/tauri-cmd';
import { sizeText } from '@/lib/work-lists/words';
import { Lines, Notice, SmallButton } from '@/shell/changes/bits';
import { errorText } from '@/shell/settings/section';
import { MAX_EDITABLE_BYTES } from '@/viewer/editing/text-document';
import { compare, type Compared } from '@/viewer/history/compare';
import { onDisk } from '@/viewer/history/disk';

import { fileKey } from './place';
import type { Source, StepAt } from './source';

const lf = (text: string) => text.replace(/\r\n?/g, '\n');

export type Now =
	| { kind: 'gone' | 'unknown' | 'same' | 'far' }
	| { kind: 'not text'; size: number | null }
	| { kind: 'changed'; diff: Compared }
	/** Of what was added, piece by piece: in which line it is now. */
	| { kind: 'parts'; pieces: { text: string; line: number | null }[]; removed: number };

/** `now`: the text of the file, `null` if there is none. */
export async function against(after: ReplayAfter | undefined, now: string | null): Promise<Now> {
	if (now === null) return { kind: 'gone' };
	if (!after) return { kind: 'unknown' };
	const is = lf(now);
	if (after.whole !== null) {
		const was = lf(after.whole);
		if (was === is) return { kind: 'same' };
		const diff = await compare(was, is);
		return diff ? { kind: 'changed', diff } : { kind: 'far' };
	}
	// The places of one patch can be joined in here, so each piece is looked for by itself.
	const pieces: { text: string; line: number | null }[] = [];
	const lines = `\n${is}\n`;
	let removed = 0;
	for (const part of after.parts) {
		const diff = await compare(lf(part.was), lf(part.is));
		if (!diff || diff.clipped) return { kind: 'far' };
		removed += diff.removed;
		for (const rows of diff.parts) {
			let piece: string[] = [];
			const end = () => {
				const text = piece.join('\n');
				piece = [];
				// An empty line is everywhere.
				if (!text.trim()) return;
				// A part can begin in the middle of a line.
				const whole = lines.indexOf(`\n${text}\n`);
				const at = whole >= 0 ? whole + 1 : lines.indexOf(text);
				pieces.push({ text, line: at < 0 ? null : lines.slice(0, at).split('\n').length - 1 });
			};
			for (const r of rows) {
				if (r.mark === '+') piece.push(r.text);
				else if (r.mark === ' ') end();
			}
			end();
		}
	}
	return pieces.length === 0 && removed === 0
		? { kind: 'unknown' }
		: { kind: 'parts', pieces, removed };
}

export function CompareNow({
	source,
	at,
	named,
	path,
	inWsl,
	cwd,
	later,
}: {
	source: Source;
	at: StepAt;
	/** As the record has it. */
	named: string;
	path: string;
	inWsl: boolean;
	cwd: string | null;
	/** How many later steps changed it too. */
	later: number;
}) {
	const q = useQuery({
		queryKey: queryKeys.replay.now(source.key, at.off, at.part, path),
		queryFn: async (): Promise<Now> => {
			// Before it is read: how large it can be nobody knows.
			const size = await fsStat(path).then(
				(s) => s.size,
				() => 0
			);
			if (size > MAX_EDITABLE_BYTES) return { kind: 'not text', size };
			const [files, disk] = await Promise.all([source.after(at), onDisk(path)]);
			const { contents } = disk;
			if (contents.kind !== 'text' && contents.kind !== 'nothing') {
				return { kind: 'not text', size: 'size' in contents ? contents.size : null };
			}
			const after = files.find((f) => fileKey(f.path, cwd) === fileKey(named, cwd));
			return against(after, contents.kind === 'text' ? contents.text : null);
		},
		staleTime: 0,
		gcTime: 0,
		retry: false,
	});
	const again = (
		<SmallButton disabled={q.isFetching} onClick={() => void q.refetch()}>
			{q.error ? 'Try again' : 'Look again'}
		</SmallButton>
	);
	if (q.error) {
		const why = errorText(q.error);
		if (isFolderRefusal(why)) return <FolderRefused folder={splitPath(path).dir} />;
		return (
			<Notice kind="danger" title="Couldn’t compare it" actions={again}>
				{why}
			</Notice>
		);
	}
	if (!q.data) {
		return (
			<p role="status" className="m-0 text-muted-foreground">
				{inWsl ? 'Reading. If WSL isn’t running, it takes a moment to start.' : 'Reading…'}
			</p>
		);
	}
	const { title, more } = inWords(q.data);
	return (
		<section aria-label="Compared with now" className="flex flex-col gap-2">
			<Notice kind="plain" title={title} actions={again}>
				{[
					more,
					later > 0 &&
						`${later === 1 ? 'A later step' : `${later} later steps`} here changed this file again.`,
				]
					.filter(Boolean)
					.join(' ')}
			</Notice>
			{q.data.kind === 'changed' && (
				<>
					{q.data.diff.parts.map((rows, i, all) => (
						<Lines
							// biome-ignore lint/suspicious/noArrayIndexKey: all of them come at once
							key={i}
							rows={rows}
							label={`Difference ${i + 1} of ${all.length} between then and now`}
						/>
					))}
					{q.data.diff.clipped && (
						<p className="m-0 text-muted-foreground">There is more than can be shown here.</p>
					)}
				</>
			)}
			{q.data.kind === 'parts' &&
				q.data.pieces.map(({ text, line }, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: all of them come at once
					<div key={i}>
						<h3 className="m-0 mb-1 text-xs font-medium text-muted-foreground">
							{line === null ? 'Not there like this any more' : `Still there, at line ${line}`}
						</h3>
						<Lines
							rows={text
								.split('\n')
								.map((t, n) => ({ mark: line === null ? '-' : ' ', n: (line ?? 1) + n, text: t }))}
							numbered={line !== null}
							label={line === null ? 'Not there any more' : 'Still there'}
						/>
					</div>
				))}
		</section>
	);
}

function inWords(now: Now): { title: string; more: string } {
	switch (now.kind) {
		case 'gone':
			return { title: 'This file isn’t there any more', more: '' };
		case 'same':
			return { title: 'It’s still as this step left it', more: '' };
		case 'far':
			return { title: 'Too much is different to show it line by line', more: '' };
		case 'not text':
			return {
				title: 'It can’t be compared',
				more: `What is there now isn’t text, or is too large${now.size === null ? '' : ` (${sizeText(now.size)})`}.`,
			};
		case 'unknown':
			return {
				title: 'It can’t be compared',
				more: 'What this step made of the file wasn’t kept. Its history shows what is in Git.',
			};
		case 'changed': {
			const { added, removed } = now.diff;
			return {
				title: 'It’s different now',
				more: `Lines since this step: ${added} added, ${removed} removed.`,
			};
		}
		case 'parts': {
			const there = now.pieces.filter((p) => p.line !== null).length;
			const all = now.pieces.length;
			const title =
				all === 0
					? 'This step only removed lines'
					: there === all
						? 'What it wrote is still there'
						: there === 0
							? 'What it wrote isn’t there like this any more'
							: `${there} of ${all} places are still as it wrote them`;
			return {
				title,
				more: 'Only what this step changed was kept, not the whole file, so the rest can’t be compared.',
			};
		}
	}
}
