// Every tab in one searchable list: this pane's, and those of the panes behind
// a maximised one. It shows once the strip can't show them all.

import { Command } from 'cmdk';
import { ChevronDown, X } from 'lucide-react';
import { type RefObject, useEffect, useState } from 'react';
import { CommandRow } from '@/components/ui/command-row';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { findLeaf, getLeafIdsInOrder } from '@/lib/panes/pane-reducer';
import { isMaximised, usePaneStore } from '@/lib/panes/pane-store';
import type { LeafNode } from '@/lib/panes/types';
import { guardedCloseTabs } from '@/lib/panes/unsaved-guard';
import { type TabLook, useTabLook } from './tab-look';
import { tabUid } from './view-key';

/** How many tabs of the strip in `box` can't be seen whole. */
export function useCutOff(box: RefObject<HTMLElement | null>, count: number): number {
	const [cut, setCut] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: measured again when a tab comes or goes
	useEffect(() => {
		const strip = box.current?.querySelector<HTMLElement>('[role="tablist"]');
		if (!strip || typeof ResizeObserver === 'undefined') return;
		const measure = () => {
			// The button itself takes room, so what counts is what fits, not
			// what happens to be scrolled into view.
			const widths = [...strip.querySelectorAll<HTMLElement>('[role="tab"]')].map(
				(t) => t.offsetWidth
			);
			let room = strip.clientWidth;
			let fit = 0;
			for (const w of widths) {
				room -= w;
				if (room < -1) break;
				fit++;
			}
			setCut(widths.length - fit);
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(strip);
		for (const t of strip.querySelectorAll('[role="tab"]')) ro.observe(t);
		return () => ro.disconnect();
	}, [box, count]);
	return cut;
}

interface Entry {
	paneId: string;
	idx: number;
	key: string;
	look: TabLook;
}

/** What is searched, and what tells two tabs by one name apart. */
const valueOf = (e: Entry) => `${e.look.label} ${e.look.word ?? ''} ${e.key}`;
const titled = (s: string) => s.replace(/(^|\s)\S/g, (c) => c.toUpperCase());
const byRank = (a: Entry, b: Entry) => a.look.rank - b.look.rank;

export function AllTabs({ leaf, cut }: { leaf: LeafNode; cut: number }) {
	const [open, setOpen] = useState(false);
	const maximised = usePaneStore(isMaximised);
	const root = usePaneStore((s) => s.root);
	const others = maximised ? getLeafIdsInOrder(root).filter((id) => id !== leaf.id) : [];
	const elsewhere = others.reduce((n, id) => n + (findLeaf(root, id)?.tabs.length ?? 0), 0);
	if (cut === 0 && elsewhere === 0) return null;
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger className="flex h-6 shrink-0 items-center gap-1 self-center whitespace-nowrap rounded-[var(--radius-sm)] px-2 text-[13px] text-muted-foreground outline-none hover:bg-[var(--bg-raised)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-expanded:bg-[var(--bg-raised)] aria-expanded:text-foreground">
				{elsewhere > 0 ? `All ${leaf.tabs.length + elsewhere} tabs` : `${cut} more`}
				<ChevronDown aria-hidden className="size-3.5" />
			</PopoverTrigger>
			<PopoverContent
				align="end"
				aria-label="All tabs"
				className="w-[340px] max-w-[calc(100vw-16px)] overflow-hidden rounded-[var(--radius-lg)] border-[var(--edge)] bg-[var(--bg-surface)] p-0"
			>
				<List leaf={leaf} others={others} onDone={() => setOpen(false)} />
			</PopoverContent>
		</Popover>
	);
}

function List({
	leaf,
	others,
	onDone,
}: {
	leaf: LeafNode;
	others: readonly string[];
	onDone: () => void;
}) {
	const lookOf = useTabLook();
	const root = usePaneStore((s) => s.root);
	const entriesOf = (paneId: string): Entry[] =>
		(findLeaf(root, paneId)?.tabs ?? []).map((view, idx) => ({
			paneId,
			idx,
			key: tabUid(view),
			look: lookOf(view, paneId),
		}));
	const here = entriesOf(leaf.id).sort(byRank);
	const hidden = others.flatMap(entriesOf).sort(byRank);
	const ended = [...here, ...hidden].filter((e) => e.look.ended);
	const current = leaf.tabs[leaf.activeTabIdx];
	const at = here.find((e) => current && e.key === tabUid(current));

	const show = (e: Entry) => {
		const s = usePaneStore.getState();
		s.switchTab(e.paneId, e.idx);
		s.focusPane(e.paneId);
		onDone();
	};
	const closeEnded = async () => {
		onDone();
		for (const paneId of new Set(ended.map((e) => e.paneId))) {
			const gone = new Set(ended.filter((e) => e.paneId === paneId).map((e) => e.key));
			await guardedCloseTabs(paneId, (t) => gone.has(tabUid(t)));
		}
	};
	const rows = (list: Entry[]) =>
		list.map((e) => (
			<CommandRow
				key={e.key}
				value={valueOf(e)}
				onSelect={() => show(e)}
				leading={e.look.glyph}
				label={e.look.capital ? titled(e.look.label) : e.look.label}
				detail={e.look.word ?? undefined}
				size="sm"
				className="text-[13px]"
			/>
		));
	return (
		<Command label="All tabs" defaultValue={at && valueOf(at)}>
			<Command.Input
				autoFocus
				placeholder="Find a tab"
				className="h-10 w-full border-b border-border bg-transparent px-3 text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
			/>
			<Command.List className="max-h-[min(60vh,480px)] overflow-y-auto p-1 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-muted-foreground">
				<Command.Empty className="px-2 py-4 text-[13px] text-muted-foreground">
					No tab by that name.
				</Command.Empty>
				<Command.Group heading={`In this pane, ${here.length}`}>{rows(here)}</Command.Group>
				{hidden.length > 0 && (
					<Command.Group heading={`In hidden panes, ${hidden.length}`}>
						{rows(hidden)}
					</Command.Group>
				)}
				{ended.length > 0 && (
					<Command.Group className="mt-1 border-t border-border pt-1">
						<CommandRow
							value="Close tabs that ended"
							onSelect={() => void closeEnded()}
							Icon={X}
							label="Close tabs that ended"
							detail={String(ended.length)}
							size="sm"
							className="text-[13px]"
						/>
					</Command.Group>
				)}
			</Command.List>
		</Command>
	);
}
