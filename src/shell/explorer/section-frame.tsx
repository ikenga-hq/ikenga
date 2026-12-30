import { clock } from '@/shell/people/when';
import type React from 'react';
import type { ReactNode } from 'react';
import {
	ArrowDown,
	ArrowUp,
	ChevronDown,
	ChevronRight,
	EyeOff,
	FoldVertical,
	MoreHorizontal,
} from 'lucide-react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { DropdownMenuRows } from '@/shell/menu/dropdown-rows';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import type { ExplorerSectionDefinition, ExplorerSectionContext } from './section-registry';

// The drawing's words, for the right-click menu and the "⋯" alike.
const SECTION_MENU_LABELS: Readonly<Record<string, string>> = {
	'section.collapse-others': 'Close other sections',
	'section.hide': 'Hide section',
};
const SECTION_MENU_ICONS = {
	'section.collapse-others': <FoldVertical className="h-3.5 w-3.5" />,
	'section.hide': <EyeOff className="h-3.5 w-3.5" />,
	'section.move-up': <ArrowUp className="h-3.5 w-3.5" />,
	'section.move-down': <ArrowDown className="h-3.5 w-3.5" />,
};

interface SectionFrameProps {
	section: ExplorerSectionDefinition;
	context: ExplorerSectionContext;
	isOpen: boolean;
	onToggle: (exclusive: boolean) => void;
	onCollapseOthers?: () => void;
	onHideSection?: () => void;
	canMoveUp?: boolean;
	canMoveDown?: boolean;
	onMoveUp?: () => void;
	onMoveDown?: () => void;
	children: ReactNode;
}

export function SectionFrame({
	section,
	context,
	isOpen,
	onToggle,
	onCollapseOthers,
	onHideSection,
	canMoveUp = true,
	canMoveDown = true,
	onMoveUp,
	onMoveDown,
	children,
}: SectionFrameProps) {
	const hookCount = section.useCount?.(context);
	const fnCount = section.count?.(context);
	const rawCount = hookCount ?? fnCount;
	const count = typeof rawCount === 'number' && rawCount > 0 ? rawCount : undefined;
	const badge = section.badge?.(context);
	const number = count === undefined ? undefined : count > 99 ? '99+' : String(count);
	const asOf = section.useAsOf?.() ?? null;
	const old = asOf === null ? null : `as of ${clock(asOf)}`;
	const words =
		old ?? (number !== undefined ? (section.countWords?.(number) ?? number) : badge);

	const handleToggle = (e: React.MouseEvent) => {
		e.preventDefault();
		onToggle(e.altKey);
	};

	const ariaLabel = old
		? `${section.title}, ${old}`
		: count === undefined
			? section.title
			: `${section.title}, ${section.countWords?.(String(count)) ?? `${count} items`}`;

	// `section/<id>` (G-ACTIONS §1.3), resolved only while the menu is open.
	const menuHandlers = {
		'section.collapse-others': () => onCollapseOthers?.(),
		'section.hide': () => onHideSection?.(),
		'section.move-up': () => onMoveUp?.(),
		'section.move-down': () => onMoveDown?.(),
	};
	const menuDisabled = (id: string) =>
		id === 'section.move-up' ? !canMoveUp : id === 'section.move-down' ? !canMoveDown : false;

	// WP-71a: the section's own controls (`headerActions`), then its "⋯". They are
	// beside the header button, not in it: a button can't hold another one, and a
	// click on them must never reach the header's collapse toggle. Below 18rem an
	// action drops its text (`@max-[18rem]/sechead:sr-only`), so the section's own
	// title isn't cut at the default sidebar width.
	const headerActions = section.headerActions?.(context);
	const hasOwnRows = section.options !== undefined;
	const hasMenu = hasOwnRows || onHideSection !== undefined;

	return (
		<div
			className="flex flex-col border-b border-border last:border-b-0"
			data-explorer-section={section.id}
		>
			<div className="group/sechead @container/sechead flex min-h-[32px] items-center gap-1 pr-2 hover:bg-accent/50">
				<EffectiveContextMenu
					menuId={`section/${section.id}`}
					handlers={menuHandlers}
					disabled={menuDisabled}
					labels={SECTION_MENU_LABELS}
					icons={SECTION_MENU_ICONS}
				>
					<button
						type="button"
						data-explorer-row="header"
						data-explorer-header="true"
						data-section-id={section.id}
						className="flex min-h-[32px] min-w-0 flex-1 items-center gap-1.5 pl-2 text-left text-[13px] outline-none focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[by-key]:bg-accent data-[by-key]:ring-2 data-[by-key]:ring-inset data-[by-key]:ring-ring"
						aria-expanded={isOpen}
						aria-label={ariaLabel}
						onClick={handleToggle}
					>
						{isOpen ? (
							<ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
						) : (
							<ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
						)}
						<span className="truncate font-semibold text-foreground">{section.title}</span>
						{words && words !== '0' && (
							<span
								className={cn(
									'shrink-0 text-xs text-muted-foreground tabular-nums',
									// Closed ones are read as a list: their numbers in a column.
									!isOpen && 'ml-auto pr-1'
								)}
								aria-hidden="true"
							>
								{words}
							</span>
						)}
					</button>
				</EffectiveContextMenu>
				{headerActions && (
					<div
						className="flex shrink-0 items-center gap-1"
						data-explorer-header-actions={section.id}
					>
						{headerActions}
					</div>
				)}
				{hasMenu && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<button
								type="button"
								aria-label={`Options for ${section.title}`}
								title={`Options for ${section.title}`}
								className={cn(
									'flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:opacity-100',
									// A closed section's shows when it is pointed at or focused. Always
									// where nothing can be pointed at.
									!isOpen &&
										'opacity-0 group-focus-within/sechead:opacity-100 group-hover/sechead:opacity-100 [@media(hover:none)]:opacity-100'
								)}
							>
								<MoreHorizontal aria-hidden className="h-4 w-4" />
							</button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-56">
							{section.options?.(context)}
							{hasOwnRows && onHideSection && <DropdownMenuSeparator />}
							{onHideSection && (
								<DropdownMenuRows
									menuId={`section/${section.id}`}
									handlers={menuHandlers}
									disabled={menuDisabled}
									labels={SECTION_MENU_LABELS}
									icons={SECTION_MENU_ICONS}
								/>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</div>
			{isOpen && <div className="min-h-0 flex-1 bg-background/50">{children}</div>}
		</div>
	);
}
