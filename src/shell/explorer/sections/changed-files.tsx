// "Changed" in the sidebar's Files: the same groups as the Changes tab, to
// look at and jump from. Ticking and reverting are in the tab.

import { usePaneStore } from '@/lib/panes/pane-store';
import { gitTrouble } from '@/lib/shell/git-refusals';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { ChangeList } from '@/shell/changes/list';
import { groupsOf, type Row, splitPath } from '@/shell/changes/model';
import { errorText, useChanges, useMay, useWho } from '@/shell/changes/use-changes';
import '@/shell/changes/changes.css';

export const openChanges = () =>
	usePaneStore
		.getState()
		.addTab(usePaneStore.getState().focusedId, { kind: 'route', path: '/changes' });

export function ChangedFiles({ root }: { root: string }) {
	const { data: view, isError, error, refetch } = useChanges(root);
	const who = useWho();
	const may = useMay();
	const trouble = isError ? gitTrouble(errorText(error)) : null;
	if (!view && trouble?.kind === 'never') {
		return (
			<p data-changed-files-why="" className="px-3 py-2 text-[13px] text-muted-foreground">
				What changed isn’t shown here. {trouble.why}
			</p>
		);
	}
	if (!view) {
		return isError ? (
			<div role="alert" className="flex flex-col items-start gap-2 p-3 text-[13px]">
				<p className="font-medium text-foreground">Couldn’t read git changes</p>
				<p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{errorText(error)}</p>
				<PanelButton kind="outline" onClick={() => void refetch()}>
					Try again
				</PanelButton>
			</div>
		) : (
			<p role="status" className="px-3 py-2 text-[13px] text-muted-foreground">
				Reading what changed…
			</p>
		);
	}
	if (view.state !== 'ready' || view.files.length === 0) {
		return (
			<p className="px-3 py-2 text-[13px] text-muted-foreground">
				{view.state === 'ready'
					? 'Nothing changed since the last commit.'
					: view.state === 'unsupported'
						? 'Ikenga can’t read git in a network folder or in WSL yet.'
						: view.state === 'noGit'
							? 'Git isn’t installed on this computer.'
							: view.state === 'inside'
								? 'This folder is part of a larger git project.'
								: 'This folder isn’t tracked by git.'}
			</p>
		);
	}
	const groups = groupsOf(view.files, who.nameOf);
	const both = view.files.filter((f) => new Set(f.parts.map((p) => who.nameOf(p.who))).size > 1);
	const open = (row: Row) => {
		// A removed file has nothing to open; the tab shows what it held.
		if (
			row.file.kind === 'removed' ||
			row.file.kind === 'repository' ||
			row.file.kind === 'submodule'
		) {
			openChanges();
			return;
		}
		const panes = usePaneStore.getState();
		panes.addTab(panes.focusedId, { kind: 'artifact', path: `${root}/${row.file.path}` });
	};
	return (
		<div className="flex flex-col gap-2 p-1.5" data-changed-files="">
			<ChangeList
				label="Changed"
				groups={groups}
				who={who}
				selected={null}
				onSelect={open}
				acts={null}
			/>
			{both.length > 0 && (
				<p className="px-2 text-xs text-muted-foreground">
					{both.length === 1
						? `${splitPath(both[0]!.path)[1]} holds changes from more than one.`
						: `${both.length} files hold changes from more than one.`}
				</p>
			)}
			<div className="px-2 pb-2 pt-1">
				<PanelButton kind="outline" onClick={openChanges}>
					{may.write && !view.lookOnly && !view.noCommit ? 'Review and commit' : 'Open Changes'}
				</PanelButton>
			</div>
		</div>
	);
}
