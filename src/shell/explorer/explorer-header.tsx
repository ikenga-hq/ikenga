import { useState } from 'react';
import { ChevronsDownUp, FoldVertical, ListChecks } from 'lucide-react';
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useShellStore } from '@/lib/shell/shell-store';
import { cn } from '@/components/ui/utils';
import { builtInSections } from './section-registry';

/** Which sections to show, and all of them closed at once: beside the search box.
 *  The project itself is the title row's to show and change. */
export function ExplorerHeader() {
	const allSections = useShellStore((s) => s.explorerSections);
	const explorerSections = allSections.filter((s) => !s.hidden);
	const setExplorerSectionHidden = useShellStore((s) => s.setExplorerSectionHidden);
	const setExplorerSectionCollapsed = useShellStore((s) => s.setExplorerSectionCollapsed);

	const [previousOpenState, setPreviousOpenState] = useState<string[] | null>(null);

	const allCollapsed = explorerSections.every((s) => s.collapsed);
	const hiddenCount = allSections.length - explorerSections.length;
	const sectionsLabel = hiddenCount > 0 ? `Sections (${hiddenCount} hidden)` : 'Sections';

	const handleCollapseToggle = () => {
		if (allCollapsed) {
			// Restore previous open set
			if (previousOpenState && previousOpenState.length > 0) {
				for (const sec of explorerSections) {
					setExplorerSectionCollapsed(sec.id, !previousOpenState.includes(sec.id));
				}
			} else {
				// Fallback: restore default open set (files, artifacts, sessions, automations)
				const defaults = new Set(['files', 'artifacts', 'sessions', 'automations']);
				for (const sec of explorerSections) {
					setExplorerSectionCollapsed(sec.id, !defaults.has(sec.id));
				}
			}
		} else {
			// Save current open sections
			const currentlyOpen = explorerSections.filter((s) => !s.collapsed).map((s) => s.id);
			setPreviousOpenState(currentlyOpen);
			// Collapse all
			for (const sec of explorerSections) {
				if (!sec.collapsed) {
					setExplorerSectionCollapsed(sec.id, true);
				}
			}
		}
	};

	return (
		<div className="ml-auto flex h-8 shrink-0 items-center">
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<button
						type="button"
						className={cn(
							'rounded p-1 hover:bg-accent hover:text-accent-foreground min-h-[24px] min-w-[24px] flex items-center justify-center focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus:outline-none',
							hiddenCount > 0 ? 'text-foreground' : 'text-muted-foreground'
						)}
						title={sectionsLabel}
						aria-label={sectionsLabel}
					>
						<ListChecks className="h-4 w-4" />
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-48">
					<DropdownMenuLabel className="text-xs">Show in Explorer</DropdownMenuLabel>
					{allSections.map((sec) => {
						const def = builtInSections.find((d) => d.id === sec.id);
						if (!def) return null;
						return (
							<DropdownMenuCheckboxItem
								key={sec.id}
								checked={!sec.hidden}
								onCheckedChange={(shown) => setExplorerSectionHidden(sec.id, !shown)}
								// Stay open: several sections are often changed at once.
								onSelect={(e) => e.preventDefault()}
								className="text-xs"
							>
								{def.title}
							</DropdownMenuCheckboxItem>
						);
					})}
				</DropdownMenuContent>
			</DropdownMenu>
			<button
				type="button"
				onClick={handleCollapseToggle}
				className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground min-h-[24px] min-w-[24px] flex items-center justify-center focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus:outline-none"
				title={allCollapsed ? 'Restore sections' : 'Collapse all sections'}
				aria-label={allCollapsed ? 'Restore sections' : 'Collapse all sections'}
			>
				{allCollapsed ? (
					<FoldVertical className="h-4 w-4" />
				) : (
					<ChevronsDownUp className="h-4 w-4" />
				)}
			</button>
		</div>
	);
}
