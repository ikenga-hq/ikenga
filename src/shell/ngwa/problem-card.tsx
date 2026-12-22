// A problem, in full, with what can be done about it.

import { useState } from 'react';
import type { EquipRow, Problem } from '@/lib/ngwa/equipment';
import { copiesKey, useKeptCopies } from '@/lib/ngwa/kept-copies';
import type { NgwaAct, NgwaItemActionSet } from '@/lib/ngwa/use-ngwa-actions';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { Note } from './ngwa-page';
import type { ProblemActions } from './use-problem-actions';

export function ActButton({
	act,
	kind = 'outline',
	label,
}: {
	act: NgwaAct;
	kind?: 'primary' | 'outline' | 'quiet';
	label?: string;
}) {
	return (
		<PanelButton
			kind={kind}
			disabled={act.disabledReason !== undefined}
			title={act.disabledReason ?? act.title}
			onClick={act.run}
		>
			{label ?? act.label}
		</PanelButton>
	);
}

/** The buttons of one problem. The first is the way most people want. */
function Buttons({
	problem,
	row,
	actions,
	personal,
	fix,
	onSection,
}: {
	problem: Problem;
	row: EquipRow;
	actions: NgwaItemActionSet | null;
	/** Actions for the personal copy, when there are two. */
	personal: NgwaItemActionSet | null;
	fix: ProblemActions;
	onSection: (id: string) => void;
}) {
	const keep = useKeptCopies((s) => s.keep);
	const [showWhy, setShowWhy] = useState(false);
	const id = row.item?.id ?? row.issue?.id ?? '';
	switch (problem.kind) {
		case 'copies': {
			const c = row.conflict;
			if (!c) return null;
			return (
				<>
					<PanelButton kind="outline" onClick={() => keep(copiesKey(c))}>
						Keep both
					</PanelButton>
					<PanelButton kind="outline" onClick={() => onSection('copies')}>
						Compare them
					</PanelButton>
					{personal && <ActButton act={personal.remove} label="Remove personal copy…" />}
				</>
			);
		}
		case 'update':
			return actions && <ActButton act={actions.update} kind="primary" label="Update" />;
		case 'approval':
			return (
				<PanelButton kind="primary" onClick={() => row.item && fix.review(row.item)}>
					See what it asks for
				</PanelButton>
			);
		case 'stopped':
			return (
				<PanelButton kind="outline" onClick={() => void fix.restart(id, row.label)}>
					Start it again
				</PanelButton>
			);
		case 'blocked':
			return (
				<>
					<PanelButton kind="outline" onClick={() => onSection('permissions')}>
						See its access
					</PanelButton>
					<PanelButton
						kind="quiet"
						onClick={() => fix.clearStopped(id, row.label, row.stopped.length)}
					>
						Clear
					</PanelButton>
				</>
			);
		case 'link':
			return actions && <ActButton act={actions.remove} />;
		case 'broken': {
			const issue = row.issue;
			if (!issue) return null;
			return (
				<>
					{fix.canReinstall(issue) && (
						<PanelButton
							kind="primary"
							disabled={fix.desktopOnly !== undefined}
							title={fix.desktopOnly}
							onClick={() => fix.reinstall(issue.id)}
						>
							Reinstall
						</PanelButton>
					)}
					<PanelButton
						kind="outline"
						disabled={fix.desktopOnly !== undefined}
						title={fix.desktopOnly}
						onClick={() => fix.remove(issue)}
					>
						Remove…
					</PanelButton>
					<PanelButton kind="quiet" onClick={() => fix.handOver(issue)}>
						Hand to Chi
					</PanelButton>
					<PanelButton kind="quiet" aria-expanded={showWhy} onClick={() => setShowWhy((v) => !v)}>
						{showWhy ? 'Hide details' : 'Show details'}
					</PanelButton>
					{showWhy && (
						<p className="w-full font-mono text-xs text-foreground [overflow-wrap:anywhere]">
							{issue.detail}
							{issue.install_path && ` (${issue.install_path})`}
						</p>
					)}
				</>
			);
		}
	}
}

const TITLE: Partial<Record<Problem['kind'], (r: EquipRow) => string>> = {
	copies: () => 'Two copies are installed',
	update: (r) => {
		const p = r.problems.find((x) => x.kind === 'update');
		const to = p?.text
			.split(' to ')
			.pop()
			?.replace(/ is ready$/, '');
		return to ? `${to} is ready` : 'An update is ready';
	},
};

export function ProblemCards(props: {
	row: EquipRow;
	actions: NgwaItemActionSet | null;
	personal: NgwaItemActionSet | null;
	fix: ProblemActions;
	onSection: (id: string) => void;
}) {
	const { row } = props;
	return row.problems.map((p) => (
		<Note
			key={p.kind}
			data-problem={p.kind}
			tone={p.tone === 'info' ? 'plain' : p.tone}
			title={TITLE[p.kind]?.(row) ?? p.short}
			actions={<Buttons {...props} problem={p} />}
		>
			{p.kind === 'copies' && row.item?.scope.kind === 'project'
				? `Sessions in ${row.worksIn} use the project’s copy. Your personal copy is used everywhere else.`
				: p.kind === 'update' && row.item?.version
					? `You have ${row.item.version}.`
					: `${p.text}.`}
		</Note>
	));
}
