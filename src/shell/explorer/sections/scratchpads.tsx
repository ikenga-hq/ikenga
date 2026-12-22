import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText } from 'lucide-react';
import { ListRow } from '@/components/ui/list-row';
import type { ScratchpadListEntry } from '@/lib/iyke/memory';
import { usePaneStore } from '@/lib/panes/pane-store';
import { isRemoteWebSession } from '@/lib/tauri-cmd';
import {
	hasKeptPad,
	invalidateScratchpads,
	padKey,
	scratchpadsQueryOptions,
	usePadStore,
	useScratchpadList,
} from '@/lib/work-lists/scratchpads';
import { projectScope } from '@/lib/work-lists/todos';
import { EffectiveContextMenu } from '@/shell/menu/effective-context-menu';
import { askAndRemovePad } from '@/shell/scratchpads/scratchpad-editor';
import { inDesktopApp } from '@/shell/work-lists/not-here';
import { SectionErrorRow } from '../section-error-row';
import type { ExplorerSectionContext } from '../section-registry';
import { SectionEmpty, SectionNote } from './section-empty';

/** Nothing when they couldn't be read. */
export function useScratchpadsCount(projectId: string): number | undefined {
	const { data } = useQuery({
		...scratchpadsQueryOptions(projectScope(projectId)),
		enabled: !isRemoteWebSession(),
	});
	return data?.length;
}

function openPage() {
	const { focusedId, addTab } = usePaneStore.getState();
	addTab(focusedId, { kind: 'route', path: '/scratchpads' });
}

function List({ projectId }: ExplorerSectionContext) {
	const scope = projectScope(projectId);
	const qc = useQueryClient();
	const list = useScratchpadList(scope);
	const docs = usePadStore((s) => s.docs);

	const open = (name: string) => {
		const { focusedId, addTab } = usePaneStore.getState();
		addTab(focusedId, { kind: 'scratchpad', scope, name });
	};
	const openBeside = (name: string) => {
		const { focusedId, placeView } = usePaneStore.getState();
		placeView(focusedId, { kind: 'scratchpad', scope, name }, 'right');
	};
	const remove = async (pad: ScratchpadListEntry) => {
		await askAndRemovePad(scope, pad.name, pad.updated_at, hasKeptPad(scope, pad.name));
		void invalidateScratchpads(qc, scope);
	};

	const failed = list.problem && (
		<SectionErrorRow
			message="Couldn't read your scratchpads"
			detail={list.problem}
			onRetry={list.retry}
			actionLabel="Try again"
		/>
	);
	if (list.state === 'failed') return failed;
	if (list.state === 'loading') return <SectionNote>Reading…</SectionNote>;
	return (
		<div className="py-1">
			{failed}
			{list.pads.length === 0 && !failed && (
				<SectionEmpty title="No scratchpads yet" action="Open scratchpads" onAction={openPage}>
					Loose notes that you and your agents can both write in.
				</SectionEmpty>
			)}
			{list.pads.map((pad) => {
				const unsaved = docs[padKey(scope, pad.name)]?.conflict || hasKeptPad(scope, pad.name);
				return (
					<EffectiveContextMenu
						key={pad.name}
						menuId="scratchpads"
						// A-9: `rename` is left out: the memory API has no rename.
						builtinsNeedHandler
						handlers={{
							open: () => open(pad.name),
							'open-to-side': () => openBeside(pad.name),
							delete: () => void remove(pad),
						}}
					>
						<ListRow
							size="sm"
							onActivate={() => open(pad.name)}
							title={pad.name}
							className="w-full gap-1.5 px-2"
						>
							<FileText aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
							<span className="flex-1 truncate text-xs">{pad.name}</span>
							{unsaved && <span className="shrink-0 text-xs text-muted-foreground">not saved</span>}
						</ListRow>
					</EffectiveContextMenu>
				);
			})}
		</div>
	);
}

export function ScratchpadsSection(props: ExplorerSectionContext) {
	return isRemoteWebSession() ? <SectionNote>{inDesktopApp('Scratchpads')}</SectionNote> : <List {...props} />;
}
