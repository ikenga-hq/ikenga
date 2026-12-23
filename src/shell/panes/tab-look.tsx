// How a tab names itself and what state it is in, for the strip and the list of
// all tabs: a session by its seat and its mark, a file by its kind and whether
// it is saved.

import {
	AppWindow,
	FileCode2,
	FileText,
	FileX2,
	Image as ImageIcon,
	LayoutGrid,
	type LucideIcon,
	NotebookPen,
	Plus,
	Table2,
	Terminal,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { StateMark as ConversationMark } from '@/conversation/state-mark';
import { EngineLogo } from '@/conversation/engine-logo';
import { sessionKey, useEditingStore } from '@/lib/editing/editing-store';
import type { PaneView } from '@/lib/panes/types';
import { useMissingFiles } from './not-found';
import { useSeatRoster } from '@/shell/companion/seat-roster';
import { stateName, useSessionStates } from '@/shell/companion/session-state';
import { useConversations } from '@/shell/conversations/store';
import { StateMark } from '@/shell/notifications/needs-you-row';
import { useTerminalStore } from '@/terminal/session-store';
import { useTerminalTitles } from '@/terminal/use-terminal-titles';
import { shouldCapitalizeLabel, viewLabel } from './pane-view-label';
import { usePaneDisplayNameResolver } from './use-pane-display-names';

export interface TabLook {
	label: string;
	/** A word of a path, to be written with a capital; not a name. */
	capital: boolean;
	/** Its mark or its icon. */
	glyph: ReactNode;
	/** "needs you", "working", "not saved". `null`: nothing worth a word. */
	word: string | null;
	/** 0: it waits for you. 1: failed. 2: works. 3: the rest. */
	rank: number;
	/** What ran in it is over. */
	ended: boolean;
	unsaved: boolean;
}

const BY_EXTENSION: readonly (readonly [RegExp, LucideIcon])[] = [
	[/\.(csv|tsv|xlsx?)$/i, Table2],
	[/\.(png|jpe?g|gif|webp|svg|avif)$/i, ImageIcon],
	[/\.html?$/i, AppWindow],
	[/\.(md|mdx|txt|pdf|docx?)$/i, FileText],
];

function iconOf(view: PaneView): LucideIcon {
	switch (view.kind) {
		case 'artifact':
			return BY_EXTENSION.find(([re]) => re.test(view.path))?.[1] ?? FileCode2;
		case 'artifact-studio':
			return view.density === 'grid' ? LayoutGrid : AppWindow;
		case 'scratchpad':
			return NotebookPen;
		case 'terminal':
			return Terminal;
		case 'new':
			return Plus;
		default:
			return AppWindow;
	}
}

const icon = (view: PaneView) => {
	const Icon = iconOf(view);
	return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
};

export function useTabLook(): (view: PaneView, paneId: string) => TabLook {
	const title = useTerminalTitles();
	const nameOfItem = usePaneDisplayNameResolver();
	const { rows: conversations } = useConversations();
	const roster = useSeatRoster();
	const states = useSessionStates(roster);
	const terminals = useTerminalStore((s) => s.tabs);
	const edits = useEditingStore((s) => s.sessions);
	const missing = useMissingFiles((s) => s.paths);

	return (view, paneId) => {
		const label = viewLabel(view, title, nameOfItem);
		const plain: TabLook = {
			label,
			capital: shouldCapitalizeLabel(view, label, nameOfItem),
			glyph: icon(view),
			word: null,
			rank: 3,
			ended: false,
			unsaved: false,
		};
		if (view.kind === 'terminal') {
			const seat = roster.seats.find(
				(s) => s.session?.kind === 'terminal' && s.session.terminal_id === view.sessionId
			);
			const tab = terminals.find((t) => t.id === view.sessionId);
			const name = seat ? `@${seat.name}` : label;
			if (!tab || tab.status === 'exited' || tab.status === 'error') {
				return {
					...plain,
					label: name,
					word: tab?.waits ? 'stopped' : 'ended',
					ended: true,
					glyph: <StateMark kind="done" />,
				};
			}
			const agent = seat || roster.unseated.some((u) => u.id === view.sessionId);
			if (!agent) return { ...plain, label: name };
			const s = states.of(seat ? `seat:${seat.id}` : `session:${view.sessionId}`);
			const waits = s.requests.length > 0;
			const kind = waits
				? 'waiting'
				: s.group === 'needs'
					? 'failed'
					: s.group === 'working'
						? 'working'
						: 'done';
			const rank = { waiting: 0, failed: 1, working: 2, done: 3 }[kind];
			return { ...plain, label: name, word: stateName(s), rank, glyph: <StateMark kind={kind} /> };
		}
		if (view.kind === 'conversation') {
			const row = conversations.find((c) => c.id === view.sessionId);
			if (!row) return plain;
			const waits = row.state === 'needs_you';
			return {
				...plain,
				word: waits ? 'needs you' : row.state === 'running' ? 'working' : null,
				rank: waits ? 0 : row.state === 'failed' ? 1 : row.state === 'running' ? 2 : 3,
				glyph: (
					<span className="flex shrink-0 items-center gap-1.5">
						{waits && (
							<span aria-hidden="true" className="flex shrink-0">
								<ConversationMark state="needs_you" />
							</span>
						)}
						<EngineLogo engine={row.engine_id} />
					</span>
				),
			};
		}
		if (view.kind === 'artifact' && missing[view.path]) {
			return {
				...plain,
				label: 'Page not found',
				glyph: <FileX2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />,
			};
		}
		if (view.kind === 'artifact' || view.kind === 'artifact-studio') {
			const edit = edits[sessionKey(view.path, paneId)];
			const unsaved = !!edit && !edit.discarded && (edit.dirty || edit.stash !== undefined);
			return { ...plain, unsaved, word: unsaved ? 'not saved' : null };
		}
		return plain;
	};
}
