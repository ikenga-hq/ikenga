import React from 'react';
import type { LucideIcon } from 'lucide-react';
import {
	Files,
	Shapes,
	TerminalSquare,
	Package,
	Clock,
	CheckSquare,
	FileEdit,
	LayoutGrid,
} from 'lucide-react';

import { FilesOptions, FilesSection, useFilesAsOf } from './sections/files';
import { ArtifactsSection } from './sections/artifacts';
import {
	SessionsNewButton,
	SessionsSeatsLink,
	SessionsSection,
	useSessionsCount,
} from './sections/sessions';
import { NgwaProjectSection, useNgwaProjectRowCount } from './sections/ngwa-project';
import { AutomationsSection } from './sections/automations';
import { TodosSection, useTodosCount } from './sections/todos';
import { ScratchpadsSection, useScratchpadsCount } from './sections/scratchpads';
import { ViewsSection } from './sections/views';

import { useGitStatus } from '@/lib/shell/use-git-status';
import { usePkgActivityBarEntries } from '@/lib/pkg/use-activity-bar-entries';

export interface ExplorerSectionContext {
	projectId: string;
}

export interface ExplorerSectionDefinition {
	id: string;
	title: string;
	icon: LucideIcon;
	render: (ctx: ExplorerSectionContext) => React.ReactNode;
	badge?: (ctx: ExplorerSectionContext) => string | undefined;
	count?: (ctx: ExplorerSectionContext) => number | undefined;
	useCount?: (ctx: ExplorerSectionContext) => number | undefined;
	/** What the count is of, beside the title. Just the number without it. */
	countWords?: (count: string) => string;
	/** While the server is away: when what is shown was true, instead of the count. */
	useAsOf?: () => number | null;
	/** The section's own rows in its `⋯`, above those every section has.
	 *  Mounted only while the menu is open. */
	options?: (ctx: ExplorerSectionContext) => React.ReactNode;
	/**
	 * WP-71a: controls for the section's header row, at its right end (D-09
	 * LISTING draws the Sessions "Seats" link there). `section-frame.tsx`
	 * renders them beside the header button, never inside it, so clicking one
	 * doesn't collapse the section. They show whether the section is open or
	 * collapsed.
	 */
	headerActions?: (ctx: ExplorerSectionContext) => React.ReactNode;
}

export const builtInSections: ExplorerSectionDefinition[] = [
	{
		id: 'files',
		title: 'Files',
		icon: Files,
		render: (ctx) => React.createElement(FilesSection, ctx),
		useCount: () => {
			const git = useGitStatus();
			return git.data?.files.size ?? 0;
		},
		countWords: (n) => `${n} changed`,
		useAsOf: useFilesAsOf,
		options: () => React.createElement(FilesOptions),
	},
	{
		id: 'artifacts',
		title: 'Artifacts',
		icon: Shapes,
		render: (ctx) => React.createElement(ArtifactsSection, ctx),
	},
	{
		id: 'sessions',
		title: 'Sessions',
		icon: TerminalSquare,
		render: (ctx) => React.createElement(SessionsSection, ctx),
		useCount: useSessionsCount,
		headerActions: (ctx) =>
			React.createElement(
				React.Fragment,
				null,
				React.createElement(SessionsNewButton, ctx),
				React.createElement(SessionsSeatsLink, ctx)
			),
	},
	{
		id: 'ngwa-project',
		title: 'Equipment',
		icon: Package,
		render: (ctx) => React.createElement(NgwaProjectSection, ctx),
		useCount: (ctx) => useNgwaProjectRowCount(ctx.projectId),
	},
	{
		id: 'automations',
		title: 'Automations',
		icon: Clock,
		render: (ctx) => React.createElement(AutomationsSection, ctx),
	},
	{
		id: 'todos',
		title: 'To-dos',
		icon: CheckSquare,
		render: (ctx) => React.createElement(TodosSection, ctx),
		useCount: (ctx) => useTodosCount(ctx.projectId),
	},
	{
		id: 'scratchpads',
		title: 'Scratchpads',
		icon: FileEdit,
		render: (ctx) => React.createElement(ScratchpadsSection, ctx),
		useCount: (ctx) => useScratchpadsCount(ctx.projectId),
	},
	{
		id: 'views',
		title: 'Views',
		icon: LayoutGrid,
		render: (ctx) => React.createElement(ViewsSection, ctx),
		useCount: () => {
			const { views } = usePkgActivityBarEntries();
			return views.length;
		},
	},
];

export const listExplorerSections = (): ExplorerSectionDefinition[] => builtInSections;
