import { useQuery } from '@tanstack/react-query';
import { Command } from 'cmdk';
import {
	FilePlus2,
	LayoutGrid,
	MessageSquarePlus,
	RotateCcw,
	Search,
	Terminal as TerminalIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CommandRow, type CommandRowProps } from '@/components/ui/command-row';
import { EngineLogo } from '@/conversation/engine-logo';
import { labelFor } from '@/lib/keymap/registry';
import { usePaneStore } from '@/lib/panes/pane-store';
import type { LeafNode, PaneView } from '@/lib/panes/types';
import { isUnderProjectRoot } from '@/lib/paths/project-root';
import { formatRelativeTime } from '@/lib/relative-time';
import { useShellStore } from '@/lib/shell/shell-store';
import { useDefaultShellProfile } from '@/lib/shell-profiles';
import { currentShare } from '@/lib/transport';
import {
	conversationTitle,
	NEW_CONVERSATION,
	rememberSessionKind,
	STATE_WORD,
	useConversations,
	useConversationsEnabled,
} from '@/shell/conversations/store';
import { NAV_GROUPS } from '@/shell/nav-config';
import type { AgentWrapOpts } from '@/terminal/claude-wrap';
import { createClaudeTerminalSession, createTerminalSession } from '@/terminal/single-terminal';
import { listViewerRecents } from '@/viewer/lib/recents';
import { useTabLook } from './tab-look';
import { useUnseenTerminals } from './unseen-terminals';

export interface Anchor {
	top: number;
	left: number;
	/** How tall the list may be. */
	room: number;
}

interface NewTabMenuProps {
	leaf: LeafNode;
	open: boolean;
	onClose: () => void;
	anchor: Anchor | null;
}

export function NewTabMenu({ leaf, open, onClose, anchor }: NewTabMenuProps) {
	const addTab = usePaneStore((s) => s.addTab);
	const focusPane = usePaneStore((s) => s.focusPane);
	const { profiles, selectedProfile, readError } = useDefaultShellProfile();

	// Read through a ref: callers hand over a new `onClose` on every render.
	const close = useRef(onClose);
	close.current = onClose;
	// Click outside to close. Defer one tick so the click that opened the
	// menu isn't itself caught here.
	useEffect(() => {
		if (!open) return;
		const from = document.activeElement;
		const onDown = () => close.current();
		const t = setTimeout(() => window.addEventListener('mousedown', onDown), 0);
		return () => {
			clearTimeout(t);
			window.removeEventListener('mousedown', onDown);
			// Back to what opened it, unless something else has the keyboard now.
			if (document.activeElement === document.body && from instanceof HTMLElement) from.focus();
		};
	}, [open]);

	const [search, setSearch] = useState('');
	/** The shells or pages behind a row that names a few of them. */
	const [shown, setShown] = useState<'shells' | 'pages' | null>(null);
	useEffect(() => {
		if (open) return;
		setSearch('');
		setShown(null);
	}, [open]);
	const conversationsOn = useConversationsEnabled();
	const { rows: conversations } = useConversations();
	const unseen = useUnseenTerminals();
	const lookOf = useTabLook();
	const root = useShellStore((s) => s.activeProject?.root_path ?? null);
	const recents = useQuery({
		queryKey: ['viewer-recents', 'new-tab'],
		queryFn: () => listViewerRecents(50),
		enabled: open && !currentShare(),
	});
	const canReopen = usePaneStore((s) => s.closedHistory.length > 0);

	if (!open || !anchor) return null;

	function commit(view: PaneView) {
		focusPane(leaf.id);
		addTab(leaf.id, view);
		onClose();
	}
	const openShell = (p: { cmd: string[]; label: string }) =>
		commit({ kind: 'terminal', sessionId: createTerminalSession({ cmd: p.cmd, title: p.label }) });
	const openAgent = (opts: AgentWrapOpts, title?: string) =>
		commit({ kind: 'terminal', sessionId: createClaudeTerminalSession(opts, title) });

	const typed = search.trim() !== '';
	const otherShells = profiles.filter((p) => p.id !== selectedProfile.id);
	const wsl = profiles.filter((p) => p.kind === 'wsl');
	const pages = NAV_GROUPS.flatMap((g) => g.items);
	const files = (recents.data ?? [])
		.filter((r) => root !== null && isUnderProjectRoot(r.path, root))
		.slice(0, typed ? 50 : 3);
	const fewOf = (names: string[], n: number) =>
		names.length > n
			? `${names.slice(0, n).join(', ')}, ${names.length - n} more`
			: names.join(', ');

	// In the page, not in the pane: a pane keeps what floats in it to itself, and
	// the pane beside it would cover the menu.
	return createPortal(
		<div
			role="dialog"
			aria-label="New tab"
			onMouseDown={(e) => e.stopPropagation()}
			onKeyDown={(e) => {
				if (e.key !== 'Escape') return;
				e.stopPropagation();
				onClose();
			}}
			className="fixed z-50 w-[340px] max-w-[calc(100vw-16px)] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--edge)] bg-[var(--bg-surface)] text-[13px] text-popover-foreground shadow-lg"
			style={{ top: anchor.top, left: anchor.left }}
		>
			<Command label="New tab" className="flex flex-col">
				<Command.Input
					autoFocus
					value={search}
					onValueChange={setSearch}
					placeholder="Open a session, file or page"
					className="h-10 w-full border-b border-border bg-transparent px-3 text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
				/>
				<Command.List
					style={{ maxHeight: anchor.room }}
					className="overflow-y-auto p-1 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-muted-foreground"
				>
					<Command.Group heading="Start">
						{conversationsOn && !currentShare() && (
							<MenuItem
								onSelect={() => {
									rememberSessionKind('conversation');
									commit({ kind: 'conversation', sessionId: NEW_CONVERSATION });
								}}
								Icon={MessageSquarePlus}
								label="New conversation"
							/>
						)}
						<MenuItem
							onSelect={() => openAgent({})}
							leading={<EngineLogo engine="claude-code" decorative />}
							label="New Claude session"
							shortcut={labelFor('pane.new-claude-terminal')}
						/>
						<MenuItem
							// Plan, review and orchestrate work starts on the catalog's plan
							// model (WP-11) unless one is chosen.
							onSelect={() => openAgent({ role: 'plan' }, 'claude · plan')}
							leading={<EngineLogo engine="claude-code" decorative />}
							label="New Claude session, plan first"
						/>
						{(typed || shown === 'shells') &&
							wsl.map((p) => (
								<MenuItem
									key={`claude-${p.id}`}
									onSelect={() => openAgent({ shellTarget: 'wsl', wslDistro: p.distro })}
									leading={<EngineLogo engine="claude-code" decorative />}
									label={`New Claude session in ${p.label}`}
								/>
							))}
						<MenuItem
							onSelect={() => openAgent({ engine: 'codex' }, 'codex')}
							leading={<EngineLogo engine="codex" decorative />}
							label="New Codex session"
						/>
						{readError && (
							// Couldn't read the saved default / custom shells: say the
							// terminal below is a fallback instead of opening it silently.
							<div
								role="alert"
								data-testid="new-tab-shell-read-error"
								className="px-2 py-1.5 text-xs text-[var(--danger-text)]"
							>
								{readError}
							</div>
						)}
						<MenuItem
							onSelect={() => openShell(selectedProfile)}
							Icon={TerminalIcon}
							label="New terminal"
							detail={selectedProfile.label}
							shortcut={labelFor('pane.new-shell-terminal')}
						/>
						{!typed && shown !== 'shells' && otherShells.length > 0 && (
							<MenuItem
								onSelect={() => setShown('shells')}
								Icon={TerminalIcon}
								label="Other shells"
								detail={fewOf(
									otherShells.map((p) => p.label),
									2
								)}
							/>
						)}
						{(typed || shown === 'shells') &&
							otherShells.map((p) => (
								<MenuItem
									key={p.id}
									onSelect={() => openShell(p)}
									Icon={TerminalIcon}
									label={p.label}
									detail={p.cmd.join(' ')}
								/>
							))}
					</Command.Group>

					{unseen.length > 0 && (
						<Command.Group heading="Running, not open here">
							{unseen.map((t) => {
								const look = lookOf({ kind: 'terminal', sessionId: t.id }, leaf.id);
								return (
									<MenuItem
										key={t.id}
										value={`${look.label} ${t.id}`}
										onSelect={() => commit({ kind: 'terminal', sessionId: t.id })}
										leading={look.glyph}
										label={look.label}
										detail={look.word ?? undefined}
									/>
								);
							})}
						</Command.Group>
					)}

					{conversationsOn && conversations.length > 0 && (
						<Command.Group heading="Conversations">
							{conversations.slice(0, typed ? undefined : 5).map((c) => (
								<MenuItem
									key={c.id}
									value={`${conversationTitle(c)} ${c.id}`}
									onSelect={() => commit({ kind: 'conversation', sessionId: c.id })}
									leading={<EngineLogo engine={c.engine_id} />}
									label={conversationTitle(c)}
									detail={STATE_WORD[c.state]}
								/>
							))}
						</Command.Group>
					)}

					{files.length > 0 && (
						<Command.Group heading="Recent">
							{files.map((r) => {
								const view = { kind: 'artifact', path: r.path } as const;
								const look = lookOf(view, leaf.id);
								return (
									<MenuItem
										key={r.path}
										value={r.path}
										onSelect={() => commit(view)}
										leading={look.glyph}
										label={look.label}
										detail={formatRelativeTime(r.last_opened)}
									/>
								);
							})}
						</Command.Group>
					)}

					<Command.Group className="mt-1 border-t border-border pt-1">
						<MenuItem
							onSelect={() => commit({ kind: 'route', path: '/projects/new-artifact' })}
							Icon={FilePlus2}
							label="New artifact"
							shortcut={labelFor('pane.new-artifact')}
						/>
						{!typed && shown !== 'pages' && (
							<MenuItem
								onSelect={() => setShown('pages')}
								Icon={LayoutGrid}
								label="Open a page"
								detail={fewOf(
									pages.map((p) => p.label),
									2
								)}
							/>
						)}
						{(typed || shown === 'pages') &&
							pages.map(({ to, label, Icon }) => (
								<MenuItem
									key={to}
									onSelect={() => commit({ kind: 'route', path: to })}
									Icon={Icon}
									label={label}
								/>
							))}
						{!typed && canReopen && (
							<MenuItem
								onSelect={() => {
									focusPane(leaf.id);
									usePaneStore.getState().reopenLastClosed();
									onClose();
								}}
								Icon={RotateCcw}
								label="Reopen closed tab"
								shortcut={labelFor('pane.reopen')}
							/>
						)}
						{typed && (
							<Command.Item
								forceMount
								value="search everything"
								onSelect={() => {
									onClose();
									// Lazy: the palette lists panes and their tabs itself.
									void import('@/shell/command-palette').then((m) => m.openCommandPalette());
								}}
								className="flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-muted-foreground aria-selected:bg-[var(--bg-raised)] aria-selected:text-foreground"
							>
								<Search aria-hidden className="size-3.5" />
								<span>Something else? Go to anything</span>
							</Command.Item>
						)}
					</Command.Group>
				</Command.List>
			</Command>
		</div>,
		document.body
	);
}

// New-tab rows share the consolidated `CommandRow` (size `sm`); thin alias
// binds the size so the call sites above stay terse.
function MenuItem(props: Omit<CommandRowProps, 'size' | 'as'>) {
	return <CommandRow size="sm" className="text-[13px]" {...props} />;
}

const MENU_WIDTH = 340;
const MENU_HEIGHT = 520;

export function useAnchorRect(open: boolean, ref: React.RefObject<HTMLElement | null>) {
	const [rect, setRect] = useState<Anchor | null>(null);
	useEffect(() => {
		if (!open) {
			setRect(null);
			return;
		}
		if (!ref.current) return;
		const r = ref.current.getBoundingClientRect();
		const top = Math.min(r.bottom + 2, Math.max(8, window.innerHeight - MENU_HEIGHT - 8));
		// Under the button, to the side that has the room.
		const fits = r.left + MENU_WIDTH + 8 <= window.innerWidth;
		const left = Math.max(8, fits ? r.left : r.right - MENU_WIDTH);
		setRect({ top, left, room: Math.min(MENU_HEIGHT - 42, window.innerHeight - top - 52) });
	}, [open, ref]);
	return rect;
}
