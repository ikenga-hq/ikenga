// The page somebody else saved beside the one with the person's unsaved edits.
// It only shows them: what to do is chosen in the notice above it
// (`FileNotices`).

import { useMemo } from 'react';
import { cn } from '@/components/ui/utils';
import { onDay } from '@/lib/work-lists/words';
import { useSavedBy } from '@/viewer/editing/file-notices';
import type { Unsaved } from '@/viewer/lib/unsaved-page';
import { DifferenceList } from './difference-list';
import { pickRenderer } from './renderers';

export function BothPages({
	path,
	paneId,
	wide,
	theirs,
	mine,
}: {
	path: string;
	paneId: string;
	wide: boolean;
	/** The text on disk, and the unsaved one. */
	theirs: string;
	mine: string;
}) {
	const { Component } = pickRenderer(path);
	const saved = useSavedBy(path, theirs);
	const who = saved?.name ? `${saved.name}’s` : 'The saved page';
	// biome-ignore lint/correctness/useExhaustiveDependencies: saved again is loaded again
	const left = useMemo<Unsaved>(() => ({ text: null }), [theirs]);
	const right = useMemo<Unsaved>(() => ({ text: mine }), [mine]);
	const side = (title: string, about: string, unsaved: Unsaved) => (
		<section aria-label={title} className="flex min-h-0 min-w-0 flex-col gap-2">
			<div className="min-w-0">
				<h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
				<p className="truncate text-xs text-muted-foreground">{about}</p>
			</div>
			<div className="min-h-0 flex-1 overflow-hidden rounded-[var(--radius-md)] border border-border bg-[var(--bg-sunken)]">
				<Component path={path} paneId={paneId} density="compare" source="pane" unsaved={unsaved} />
			</div>
		</section>
	);
	return (
		<div
			data-testid="both-pages"
			className={cn('flex h-full flex-col gap-4 p-4', !wide && 'overflow-y-auto')}
		>
			<div
				className={cn(
					'grid gap-4',
					wide ? 'min-h-0 flex-[3] grid-cols-2' : 'shrink-0 auto-rows-[24rem]'
				)}
			>
				{side(who, saved?.at ? `Saved ${onDay(saved.at, Date.now())}` : 'On disk now', left)}
				{side('Yours', 'Not saved', right)}
			</div>
			<div className={cn('flex flex-col', wide ? 'min-h-0 flex-[2]' : 'shrink-0')}>
				<DifferenceList
					left={theirs}
					right={mine}
					leftName={saved?.name ? who : 'the saved page'}
					rightName="yours"
				/>
			</div>
		</div>
	);
}
