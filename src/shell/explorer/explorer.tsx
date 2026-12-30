import { useRef, useCallback, type KeyboardEvent } from 'react';
import { focusByKey } from '@/lib/focus-by-key';
import { useCommands } from '@/lib/keymap/dispatcher';
import { useShellStore } from '@/lib/shell/shell-store';
import { useFindStore } from '@/lib/shell/find-store';
import { OUT_OF_REACH, useOutOfReach } from '@/lib/transport/out-of-reach';
import { ExplorerHeader } from './explorer-header';
import { FindBox, FindResults } from './find';
import { builtInSections } from './section-registry';
import { SectionFrame } from './section-frame';

/**
 * `only` pins the Explorer to one built-in section, always open, with no
 * header or reorder/hide affordances. D-01 gives the Chi and Ngwa rail
 * modes that body: Chi shows `sessions`, Ngwa shows `ngwa-project`.
 */
export function Explorer({ only }: { only?: string } = {}) {
	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const explorerSections = useShellStore((s) => s.explorerSections);
	const setExplorerSectionCollapsed = useShellStore((s) => s.setExplorerSectionCollapsed);
	const setExplorerSectionHidden = useShellStore((s) => s.setExplorerSectionHidden);
	const moveExplorerSection = useShellStore((s) => s.moveExplorerSection);

	const previousOpenState = useRef<string[] | null>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const typeaheadBuffer = useRef<string>('');
	const typeaheadTimer = useRef<number | null>(null);

	// Hidden sections are left alone by collapse / restore, so one that comes
	// back is as it was. The header's Sections menu brings them back.
	const shownSections = explorerSections.filter((sec) => !sec.hidden);
	const visibleSections = only ? [{ id: only, collapsed: false }] : shownSections;

	const handleSectionToggle = (sectionId: string, exclusive: boolean) => {
		const currentlyOpen = visibleSections.filter((s) => !s.collapsed).map((s) => s.id);

		if (exclusive) {
			const isAlreadyExclusive = currentlyOpen.length === 1 && currentlyOpen[0] === sectionId;
			if (isAlreadyExclusive && previousOpenState.current && previousOpenState.current.length > 0) {
				// Restore previous open set
				const toRestore = previousOpenState.current;
				previousOpenState.current = null;
				for (const s of shownSections) {
					const shouldBeOpen = toRestore.includes(s.id);
					if (s.collapsed === shouldBeOpen) {
						setExplorerSectionCollapsed(s.id, !shouldBeOpen);
					}
				}
			} else {
				// Save current open state and make this section exclusive
				previousOpenState.current = currentlyOpen;
				for (const s of shownSections) {
					if (s.id === sectionId) {
						setExplorerSectionCollapsed(s.id, false);
					} else {
						if (!s.collapsed) setExplorerSectionCollapsed(s.id, true);
					}
				}
			}
		} else {
			const target = explorerSections.find((s) => s.id === sectionId);
			if (target) {
				setExplorerSectionCollapsed(sectionId, !target.collapsed);
			}
		}
	};

	const handleCollapseOthers = (sectionId: string) => {
		for (const s of shownSections) {
			if (s.id === sectionId) {
				if (s.collapsed) setExplorerSectionCollapsed(s.id, false);
			} else {
				if (!s.collapsed) setExplorerSectionCollapsed(s.id, true);
			}
		}
	};

	const getVisibleRows = useCallback((): HTMLElement[] => {
		if (!containerRef.current) return [];
		const rows = Array.from(
			containerRef.current.querySelectorAll<HTMLElement>('[data-explorer-row], [data-list-row]')
		);
		return rows.filter((el) => el.offsetParent !== null);
	}, []);

	const getSectionHeaders = useCallback((): HTMLElement[] => {
		if (!containerRef.current) return [];
		const headers = Array.from(
			containerRef.current.querySelectorAll<HTMLElement>('[data-explorer-header="true"]')
		);
		return headers.filter((el) => el.offsetParent !== null);
	}, []);

	// WP-56 (G-ACTIONS §10.2/§10.6, off-list): ⌘⇧[ / ⌘⇧] → previous / next
	// section header (spec §6.3), migrated from the `handleKeyDown` branch
	// below to the registry `explorer.section-prev/next` commands. Scoped by
	// the existing `explorerFocus` key (§4.3) — already backed by the
	// `[data-explorer-section]` fallback marker, so no new focus key is
	// needed for this one.
	const moveSectionHeaderFocus = useCallback(
		(direction: 1 | -1) => {
			const headers = getSectionHeaders();
			if (headers.length === 0) return;
			const currentFocused = document.activeElement as HTMLElement | null;
			const currentIndex = headers.findIndex((h) => h === currentFocused || h.contains(currentFocused));
			const nextIndex =
				direction === -1
					? currentIndex > 0
						? currentIndex - 1
						: headers.length - 1
					: currentIndex < headers.length - 1
						? currentIndex + 1
						: 0;
			focusByKey(headers[nextIndex]);
		},
		[getSectionHeaders]
	);
	useCommands({
		'explorer.section-prev': () => moveSectionHeaderFocus(-1),
		'explorer.section-next': () => moveSectionHeaderFocus(1),
	});

	const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		// Letters and arrows typed in a field are the field's. A menu opened from a
		// row passes its keys through here too, though it isn't in the sidebar.
		const at = e.target as HTMLElement;
		if (at.closest('input, textarea, select') || !e.currentTarget.contains(at)) return;
		const visibleRows = getVisibleRows();
		if (visibleRows.length === 0) return;

		const currentFocused = document.activeElement as HTMLElement | null;
		let currentIndex = visibleRows.findIndex((r) => r === currentFocused || r.contains(currentFocused));

		if (currentIndex === -1 && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')) {
			e.preventDefault();
			focusByKey(visibleRows[0]);
			return;
		}

		if (e.key === 'ArrowDown') {
			e.preventDefault();
			const next = Math.min(currentIndex + 1, visibleRows.length - 1);
			focusByKey(visibleRows[next]);
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			const prev = Math.max(currentIndex - 1, 0);
			focusByKey(visibleRows[prev]);
		} else if (e.key === 'Home') {
			e.preventDefault();
			focusByKey(visibleRows[0]);
		} else if (e.key === 'End') {
			e.preventDefault();
			focusByKey(visibleRows[visibleRows.length - 1]);
		} else if (e.key === 'ArrowRight') {
			// Opens a closed section or folder.
			const row = visibleRows[currentIndex];
			if (row?.getAttribute('aria-expanded') === 'false') {
				e.preventDefault();
				row.click();
			}
		} else if (e.key === 'ArrowLeft') {
			// Closes an open one; from anything else, goes to what it is in.
			const row = visibleRows[currentIndex];
			if (!row) return;
			e.preventDefault();
			if (row.getAttribute('aria-expanded') === 'true') {
				row.click();
				return;
			}
			const depth = Number(row.dataset.depth ?? 0);
			const folder = visibleRows
				.slice(0, currentIndex)
				.findLast((r) => r.dataset.depth !== undefined && Number(r.dataset.depth) < depth);
			const header = row
				.closest('[data-explorer-section]')
				?.querySelector<HTMLElement>('[data-explorer-header="true"]');
			focusByKey(folder ?? header);
		} else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
			// Typeahead buffer (500ms)
			typeaheadBuffer.current += e.key.toLowerCase();
			if (typeaheadTimer.current !== null) {
				window.clearTimeout(typeaheadTimer.current);
			}
			typeaheadTimer.current = window.setTimeout(() => {
				typeaheadBuffer.current = '';
			}, 500);

			const query = typeaheadBuffer.current;
			// Find next row starting with query (cycle from current index + 1)
			const count = visibleRows.length;
			for (let i = 1; i <= count; i++) {
				const checkIndex = (currentIndex + i) % count;
				const text = visibleRows[checkIndex]?.textContent?.trim().toLowerCase() ?? '';
				if (text.startsWith(query)) {
					focusByKey(visibleRows[checkIndex]);
					break;
				}
			}
		}
	};

	const finding = useFindStore((s) => s.text !== '') && !only;
	/** The first one found; without a search, the first row there is. */
	const foundRow = () => getVisibleRows()[0];
	/** Inside files the first row is a file's, which only opens and closes its lines. */
	const foundLine = () => getVisibleRows().find((r) => r.dataset.findLine !== undefined);

	const away = useOutOfReach() !== null;
	const context = { projectId: activeProjectId };
	const regionLabel = only
		? `${builtInSections.find((d) => d.id === only)?.title ?? only} section`
		: 'Explorer sections';

	return (
		<div className="flex flex-col h-full bg-background text-foreground">
			{!only && (
				<div className="flex shrink-0 items-start gap-1 border-b border-border py-2 pl-2 pr-1">
					<FindBox
						onDown={() => focusByKey(foundRow())}
						onOpen={() => (foundLine() ?? foundRow())?.click()}
					/>
					<ExplorerHeader />
				</div>
			)}
			{!only && away && (
				<p
					role="status"
					className="m-0 shrink-0 border-b border-border px-2.5 py-2 text-xs text-muted-foreground"
				>
					{OUT_OF_REACH} You can read what’s already open here.
				</p>
			)}
			<div
				className="flex-1 overflow-y-auto focus:outline-none"
				ref={containerRef}
				tabIndex={0}
				onKeyDown={handleKeyDown}
				role="region"
				aria-label={regionLabel}
			>
				{finding && <FindResults />}
				{/* Kept behind what is found, so they come back as they were. */}
				<div hidden={finding}>
				{visibleSections.map((sec, idx) => {
					const def = builtInSections.find((d) => d.id === sec.id);
					if (!def) return null;
					if (only) {
						return (
							<SectionFrame
								key={sec.id}
								section={def}
								context={context}
								isOpen
								onToggle={() => {}}
								canMoveUp={false}
								canMoveDown={false}
							>
								{def.render(context)}
							</SectionFrame>
						);
					}
					return (
						<SectionFrame
							key={sec.id}
							section={def}
							context={context}
							isOpen={!sec.collapsed}
							onToggle={(exclusive) => handleSectionToggle(sec.id, exclusive)}
							onCollapseOthers={() => handleCollapseOthers(sec.id)}
							onHideSection={() => setExplorerSectionHidden(sec.id, true)}
							canMoveUp={idx > 0}
							canMoveDown={idx < visibleSections.length - 1}
							onMoveUp={() => moveExplorerSection(sec.id, -1)}
							onMoveDown={() => moveExplorerSection(sec.id, 1)}
						>
							{def.render(context)}
						</SectionFrame>
					);
				})}
				</div>
			</div>
		</div>
	);
}
