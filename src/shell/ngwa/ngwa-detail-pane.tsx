// The selected thing, beside the list: its problems with their buttons, what
// it does, where it works and what it can touch. The rest is on its page.

import { useCallback, useRef, useState } from 'react';
import type { NgwaItem } from '@ikenga/contract';
import { cn } from '@/components/ui/utils';
import {
	formatUsageDisplay,
	formatUsageTooltip,
	publisherName,
	trustUnavailableReason,
} from '@/lib/ngwa/enrichment';
import type { EquipRow } from '@/lib/ngwa/equipment';
import { kindWord } from '@/lib/ngwa/location';
import { notAskedFor, permissionLines } from '@/lib/ngwa/permission-words';
import {
	type NgwaItemActionSet,
	type NgwaScopePick,
	useRemoteCheck,
} from '@/lib/ngwa/use-ngwa-actions';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { isPackageKind } from './item-sections';
import { OpenPage } from './ngwa-list';
import { DISPLAY, Fact, SideHeading } from './ngwa-page';
import { NgwaPopMenu, type PopItem } from './ngwa-scope-ops';
import { PermissionList } from './permission-list';
import { ActButton, ProblemCards } from './problem-card';
import type { ProblemActions } from './use-problem-actions';

const FROM: Record<string, string> = {
	builtin: 'comes with Ikenga',
	registry: 'from the Ikenga registry',
	git: 'from git',
	npx: 'from npx',
	catalog: 'from the Store',
	local: 'made on this computer',
	dev: 'being worked on',
};

/** "signed", "unsigned", or that nobody here can say. */
export function signedWord(item: NgwaItem): string | null {
	if (!isPackageKind(item.kind)) return item.origin.source === 'local' ? null : 'unsigned';
	if (item.origin.source === 'builtin') return null;
	if (trustUnavailableReason(item.trust)) return 'signature not checked on this server';
	return item.trust.signed ? 'signed' : 'unsigned';
}

export function subtitleOf(item: NgwaItem): string {
	return [
		kindWord(item.kind),
		item.version,
		signedWord(item),
		publisherName(item) ? `by ${publisherName(item)}` : FROM[item.origin.source],
	]
		.filter(Boolean)
		.join(' · ');
}

/** What each place gets: its own copy, the personal one, or nothing. */
function WorksIn({
	row,
	activeProject,
}: {
	row: EquipRow;
	activeProject: { id: string; name: string } | null;
}) {
	const personal = row.copies.find((c) => c.scope.kind === 'personal');
	const own = row.copies.find(
		(c) => c.scope.kind === 'project' && c.scope.project_id === activeProject?.id
	);
	const others = row.scopes.filter((s) => s !== 'personal' && s !== activeProject?.id).length;
	const state = (c: NgwaItem) => (c.state === 'disabled' ? 'Off' : 'On');
	return (
		<>
			<Fact name="Every project">{personal ? state(personal) : 'Not here'}</Fact>
			{activeProject && (
				<Fact name={activeProject.name}>
					{own
						? own.state === 'disabled'
							? 'Off'
							: personal
								? 'Uses its own copy'
								: 'On'
						: personal
							? personal.state === 'disabled'
								? 'Off'
								: isPackageKind(personal.kind)
									? 'On'
									: 'Uses the personal copy'
							: 'Not here'}
				</Fact>
			)}
			{others > 0 && (
				<Fact name="Other projects">
					{others === 1 ? '1 has its own copy' : `${others} have their own copy`}
				</Fact>
			)}
		</>
	);
}

export function Access({ item, stacked }: { item: NgwaItem; stacked?: boolean }) {
	const notChecked = trustUnavailableReason(item.trust);
	const perms = item.trust.perms;
	if (!isPackageKind(item.kind)) {
		return (
			<p className="text-[13px] text-muted-foreground">
				{item.kind === 'hook'
					? 'It runs by itself, with everything your account can do.'
					: 'Nothing of its own. It can only ask an agent, and the agent’s own limits apply.'}
			</p>
		);
	}
	if (!perms) {
		return (
			<p className="text-[13px] text-muted-foreground" data-trust-unavailable={notChecked ? '' : undefined}>
				Not known. Its description couldn’t be read here.
			</p>
		);
	}
	const lines = permissionLines(perms);
	const none = notAskedFor(lines);
	return (
		<>
			{notChecked && (
				<p className="pb-1 text-[13px] text-muted-foreground" data-trust-unavailable>
					This is what it asks for. This server doesn’t check what was allowed.
				</p>
			)}
			{lines.length > 0 && <PermissionList lines={lines} stacked={stacked} />}
			{none && <p className="pt-1.5 text-xs text-muted-foreground">{none}</p>}
		</>
	);
}

function MoreMenu({ actions, item }: { actions: NgwaItemActionSet; item: NgwaItem }) {
	const [open, setOpen] = useState<'menu' | 'move' | 'copy' | null>(null);
	const ref = useRef<HTMLSpanElement | null>(null);
	const button = useRef<HTMLButtonElement | null>(null);
	const close = useCallback(() => setOpen(null), []);
	const pick = (label: string, p: NgwaScopePick, to: 'move' | 'copy'): PopItem => ({
		label,
		disabledReason: p.disabledReason,
		keepOpen: true,
		onSelect: () => setOpen(to),
	});
	const items: PopItem[] =
		open === 'move'
			? actions.move.targets
			: open === 'copy'
				? actions.copy.targets
				: [
						{ label: actions.toggle.label, disabledReason: actions.toggle.disabledReason, onSelect: actions.toggle.run },
						pick('Move to…', actions.move, 'move'),
						pick('Copy to…', actions.copy, 'copy'),
						{ sep: true, label: '' },
						{ label: actions.update.label, disabledReason: actions.update.disabledReason, onSelect: actions.update.run },
						{
							label: actions.remove.label,
							danger: true,
							disabledReason: actions.remove.disabledReason,
							onSelect: actions.remove.run,
						},
					];
	return (
		<span ref={ref} className="pickwrap relative">
			<span
				ref={(el) => {
					button.current = el?.querySelector('button') ?? null;
				}}
			>
				<PanelButton
					kind="quiet"
					aria-haspopup="menu"
					aria-expanded={open !== null}
					onClick={() => setOpen((o) => (o ? null : 'menu'))}
				>
					More
				</PanelButton>
			</span>
			{open && (
				<NgwaPopMenu
					key={open}
					pop={{
						id: open,
						title:
							open === 'move' ? 'Move to' : open === 'copy' ? 'Copy to' : item.display_name || item.name,
						items,
					}}
					anchor={button}
					onClose={close}
					className="storepop up"
				/>
			)}
		</span>
	);
}

export interface NgwaDetailPaneProps {
	row: EquipRow;
	actionsFor?: (item: NgwaItem) => NgwaItemActionSet;
	fix: ProblemActions;
	activeProject: { id: string; name: string } | null;
	/** Open the item's page, at a section. */
	onOpen: (item: NgwaItem, section?: string) => void;
}

export function NgwaDetailPane(props: NgwaDetailPaneProps) {
	const { row, actionsFor } = props;
	const item = row.item;
	const actions = item && actionsFor ? actionsFor(item) : null;
	// A git or npx copy is compared with where it came from while it is open.
	const check = useRemoteCheck(actions?.remote);
	const ready =
		actions?.remote && check ? { ...actions, update: actions.remote.updateFor(check) } : actions;
	return <Detail {...props} actions={ready} />;
}

function Detail({
	row,
	actionsFor,
	actions,
	fix,
	activeProject,
	onOpen,
}: NgwaDetailPaneProps & { actions: NgwaItemActionSet | null }) {
	const item = row.item;
	const personalItem = row.conflict?.personal ?? null;
	return (
		<>
			<div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
				<h2 className={cn('text-xl font-medium leading-tight [overflow-wrap:anywhere]', DISPLAY)}>
					{row.label}
				</h2>
				{item ? (
					<p className="pt-1 text-[13px] text-muted-foreground">{subtitleOf(item)}</p>
				) : (
					<p className="pt-1 text-[13px] text-muted-foreground">Package</p>
				)}
				{actions?.remote && (
					<p
						data-remote-line
						className="pt-1 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]"
					>
						{actions.remote.detailLine}
					</p>
				)}
				{row.problems.length > 0 && (
					<div className="flex flex-col gap-3 pt-4">
						<ProblemCards
							row={row}
							actions={actions}
							personal={personalItem && actionsFor ? actionsFor(personalItem) : null}
							fix={fix}
							onSection={(id) => item && onOpen(item, id)}
						/>
					</div>
				)}
				{item && (
					<div className="pt-5">
						<SideHeading>What it does</SideHeading>
						<p className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
							{item.description ?? 'It doesn’t say.'}
						</p>
						<SideHeading>Works in</SideHeading>
						<WorksIn row={row} activeProject={activeProject} />
						<SideHeading>What it can touch</SideHeading>
						<Access item={item} stacked />
						<SideHeading>Used</SideHeading>
						<Fact name="Last 7 days">
							<span title={formatUsageTooltip(item.usage)} data-usage-value={formatUsageDisplay(item.usage)}>
								{formatUsageDisplay(item.usage)}
							</span>
						</Fact>
						{item.required_by.length > 0 && (
							<Fact name="Needed by">{item.required_by.map((r) => r.name).join(', ')}</Fact>
						)}
						<div className="pt-4">
							<OpenPage onClick={() => onOpen(item)} />
						</div>
					</div>
				)}
			</div>
			{item && actions && (
				<div
					data-dacts
					className="flex flex-none flex-wrap items-center gap-2 border-t border-border-soft px-5 py-3"
				>
					<ActButton act={actions.openFolder} />
					<ActButton act={actions.handToChi} />
					<MoreMenu actions={actions} item={item} />
				</div>
			)}
		</>
	);
}
