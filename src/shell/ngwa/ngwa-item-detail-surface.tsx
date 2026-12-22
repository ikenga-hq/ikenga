// One thing's page: everything Ikenga knows about it, and everything that can
// be done to it. Its sections are listed in the sidebar, or across the top
// when the sidebar isn't on screen; `?tab=` in the address says which one.

import type { NgwaItem } from '@ikenga/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, MoreHorizontal } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { formatUsageDisplay, trustUnavailableReason } from '@/lib/ngwa/enrichment';
import { buildEquipment, type EquipRow } from '@/lib/ngwa/equipment';
import { itemPath, kindWord } from '@/lib/ngwa/location';
import { notAskedFor, permissionLines } from '@/lib/ngwa/permission-words';
import {
	type CopyChoices,
	type NgwaAct,
	type NgwaActionStatus,
	type NgwaItemActionSet,
	useRemoteCheck,
} from '@/lib/ngwa/use-ngwa-actions';
import {
	claudeConfigReadFile,
	type PkgSettingsField,
	pkgSettingsGet,
	pkgSettingsSet,
	pkgTrustGrant,
	pkgTrustRevoke,
} from '@/lib/tauri-cmd';
import { NOT_AVAILABLE_ON_SERVER_LABEL } from '@/lib/transport/unavailable';
import type { WorkflowGraph } from '@/lib/workflows/graph';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { itemSections, primitiveFile, type SectionId, sectionFromTab } from './item-sections';
import { NgwaCopies } from './ngwa-copies';
import { Access, subtitleOf } from './ngwa-detail-pane';
import { NgwaFlowRenderer } from './ngwa-flow-renderer';
import { goNgwa, useNgwaSidebarShown } from './ngwa-nav';
import { Fact, FOCUS, NgwaPage, Note, SideHeading } from './ngwa-page';
import { type ConfirmRequest, errText, NgwaConfirmDialog } from './ngwa-scope-model';
import { engineName, NgwaPopMenu, type PopItem } from './ngwa-scope-ops';
import { PermissionList } from './permission-list';
import { ActButton, ProblemCards } from './problem-card';
import { usePkgWorkflowGraphs } from './use-pkg-workflow-graphs';
import type { ProblemActions } from './use-problem-actions';
import './ngwa.css';

export { isPackageKind, primitiveFile } from './item-sections';

export interface NgwaItemDetailSurfaceProps {
	item: NgwaItem;
	/** Its row in the list, with its problems and other copies. */
	row?: EquipRow | null;
	/** Everything installed, to name what came with it. */
	items?: readonly NgwaItem[];
	/** `?tab=`. */
	tab?: string | null;
	onTab?: (id: SectionId) => void;
	onBack?: () => void;
	/** What can be done to it, built by `useNgwaItemActions`. */
	actions?: NgwaItemActionSet;
	/** The same for its personal copy, when there are two. */
	personal?: NgwaItemActionSet | null;
	copyChoices?: CopyChoices | null;
	fix?: ProblemActions | null;
	projectName?: (id: string) => string;
	/** Result line of the last action. */
	status?: NgwaActionStatus | null;
}

/** The `⋯` menu. */
export function itemDotsMenuItems(a: NgwaItemActionSet, isPkg = true): PopItem[] {
	const act = (x: NgwaAct, extra: Partial<PopItem> = {}): PopItem => ({
		label: x.label,
		disabledReason: x.disabledReason,
		onSelect: x.run,
		...extra,
	});
	return [
		...(isPkg ? [act(a.openManifest)] : [act(a.toggle)]),
		act(a.revealInstallPath),
		{ sep: true, label: '' },
		...(isPkg ? [act(a.resetSettings, { danger: true })] : []),
		act(a.copyIyke),
	];
}

export function NgwaItemDetailSurface(props: NgwaItemDetailSurfaceProps) {
	const { item, actions, onTab, onBack, status = null, fix = null } = props;
	const { graphs, isLoading: flowsLoading } = usePkgWorkflowGraphs(
		item.owner_pkg_id ?? item.id,
		item.install_path
	);
	const nameOf = props.projectName ?? ((id: string) => id);
	// Rendered on its own (no list around it), it is still one row.
	const row =
		props.row ?? (buildEquipment({ items: [item], projectName: nameOf })[0] as EquipRow);
	const sections = itemSections(item, row, graphs.length);
	const [ownTab, setOwnTab] = useState<string | null>(null);
	const section = sectionFromTab(props.tab ?? ownTab, sections);
	const go = (id: SectionId) => {
		if (onTab) onTab(id);
		else setOwnTab(id);
	};
	const inSidebar = useNgwaSidebarShown();
	const isPkg = sections.some((s) => s.id === 'settings');
	const check = useRemoteCheck(actions?.remote);
	const ready =
		actions?.remote && check ? { ...actions, update: actions.remote.updateFor(check) } : actions;
	const file = primitiveFile(item);

	return (
		<NgwaPage
			testId="ngwa-item"
			lead={
				onBack &&
				!inSidebar && (
					<button
						type="button"
						onClick={onBack}
						className={cn(
							'flex items-center gap-1 self-start rounded-[var(--radius-xs)] text-[13px] text-muted-foreground hover:text-foreground',
							FOCUS
						)}
					>
						<ChevronLeft aria-hidden className="h-4 w-4" />
						Installed
					</button>
				)
			}
			title={item.display_name || item.name}
			subtitle={
				<>
					{subtitleOf(item)}
					{actions?.remote && (
						<span className="block font-mono text-xs" data-remote-line>
							{actions.remote.detailLine}
						</span>
					)}
				</>
			}
			actions={
				ready && (
					<div className="flex flex-wrap items-center gap-2" data-idacts>
						{isPkg ? (
							<>
								{ready.openView && <ActButton act={ready.openView} />}
								<ActButton act={ready.toggle} />
							</>
						) : (
							ready.briefChi && <ActButton act={ready.briefChi} />
						)}
						<DotsMenu items={itemDotsMenuItems(ready, isPkg)} />
					</div>
				)
			}
			sideLabel="About it"
			side={
				section === 'overview' && (
					<About item={item} row={row} items={props.items ?? []} actions={ready} nameOf={nameOf} />
				)
			}
		>
			{!inSidebar && (
				<div
					role="tablist"
					aria-label="Sections"
					className="flex flex-wrap gap-1 border-b border-border px-5 pb-2"
				>
					{sections.map((s) => (
						<button
							key={s.id}
							type="button"
							role="tab"
							aria-selected={s.id === section}
							onClick={() => go(s.id)}
							className={cn(
								'h-8 rounded-[var(--radius-sm)] px-2.5 text-[13px]',
								FOCUS,
								s.id === section
									? 'bg-[var(--bg-raised)] font-medium text-foreground'
									: 'text-muted-foreground hover:text-foreground'
							)}
						>
							{s.label}
						</button>
					))}
				</div>
			)}
			<div className="flex max-w-[1100px] flex-col gap-4 px-6 pb-8 pt-3">
				{section === 'overview' && (
					<Overview
						{...props}
						row={row}
						actions={ready}
						fix={fix}
						onSection={(id) => go(sectionFromTab(id, sections))}
					/>
				)}
				{section === 'permissions' && <AccessSection item={item} />}
				{section === 'settings' && <SettingsSection item={item} />}
				{section === 'files' && <FilesSection item={item} actions={ready} />}
				{section === 'usage' && <UseSection item={item} />}
				{section === 'versions' && <VersionsSection item={item} update={ready?.update} />}
				{section === 'flow' && <FlowSection graphs={graphs} isLoading={flowsLoading} />}
				{section === 'body' && file && <TextSection path={file} />}
				{section === 'scope' && <PlacesSection row={row} nameOf={nameOf} />}
				{section === 'copies' && (
					<NgwaCopies
						key={row.key}
						row={row}
						choices={props.copyChoices ?? null}
						nameOf={nameOf}
					/>
				)}
			</div>
			{(status ?? fix?.notice) && (
				<p
					role="status"
					data-mstatus
					className={cn(
						'sticky bottom-0 border-t border-border bg-[var(--bg-surface)] px-6 py-2 text-[13px]',
						(status ?? fix?.notice)?.tone === 'err' && 'text-[var(--danger-text)]'
					)}
				>
					{(status ?? fix?.notice)?.text}
				</p>
			)}
		</NgwaPage>
	);
}

function DotsMenu({ items }: { items: PopItem[] }) {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLButtonElement>(null);
	const close = useCallback(() => setOpen(false), []);
	return (
		<span className="pickwrap relative">
			<button
				ref={ref}
				type="button"
				aria-label="More"
				aria-haspopup="menu"
				aria-expanded={open}
				onClick={() => setOpen((o) => !o)}
				className={cn(
					'flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] text-muted-foreground hover:bg-[var(--bg-raised)] hover:text-foreground',
					FOCUS
				)}
			>
				<MoreHorizontal aria-hidden className="h-4 w-4" />
			</button>
			{open && (
				<NgwaPopMenu
					pop={{ id: 'item-dots', title: 'More', items }}
					anchor={ref}
					onClose={close}
					className="storepop"
				/>
			)}
		</span>
	);
}

// ─── Overview ────────────────────────────────────────────────────────────────

const HEADING = 'text-sm font-semibold';

function Overview({
	item,
	row,
	actions,
	personal = null,
	fix,
	onSection,
}: NgwaItemDetailSurfaceProps & { row: EquipRow; onSection: (id: string) => void }) {
	return (
		<>
			{fix && row.problems.length > 0 && (
				<div className="flex flex-col gap-3">
					<ProblemCards
						row={row}
						actions={actions ?? null}
						personal={personal}
						fix={fix}
						onSection={onSection}
					/>
				</div>
			)}
			<section>
				<h2 className={cn(HEADING, 'pb-1')}>What it does</h2>
				<p className="max-w-[75ch] whitespace-pre-line text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
					{item.description ?? 'It doesn’t say.'}
				</p>
			</section>
			<section>
				<h2 className={cn(HEADING, 'pb-1')}>What it can do</h2>
				<Access item={item} />
			</section>
		</>
	);
}

/** Beside the overview: where it is, what came with it, who uses it. */
function About({
	item,
	row,
	items,
	actions,
	nameOf,
}: {
	item: NgwaItem;
	row: EquipRow;
	items: readonly NgwaItem[];
	actions?: NgwaItemActionSet;
	nameOf: (id: string) => string;
}) {
	const came = items.filter((i) => i.owner_pkg_id === item.id && i.id !== item.id);
	const owner =
		item.owner_pkg_id && item.owner_pkg_id !== item.id
			? items.find((i) => i.id === item.owner_pkg_id)
			: null;
	const day = (ms: number | null) =>
		ms
			? new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
			: null;
	const installed = day(item.origin.installed_at_ms);
	return (
		<>
			<div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
				<SideHeading>Works in</SideHeading>
				{row.copies.map((c) => (
					<Fact
						key={c.id}
						name={c.scope.kind === 'personal' ? 'Every project' : nameOf(c.scope.project_id)}
					>
						{c.state === 'disabled' ? 'Off' : 'On'}
					</Fact>
				))}
				<SideHeading>Used</SideHeading>
				<Fact name="Last 7 days">{formatUsageDisplay(item.usage)}</Fact>
				{(came.length > 0 || owner || item.requires.length > 0 || item.required_by.length > 0) && (
					<>
						<SideHeading>{owner ? 'Came with' : 'Came with it'}</SideHeading>
						{owner && <Fact name={kindWord(owner.kind)}>{owner.display_name || owner.name}</Fact>}
						{came.map((c) => (
							<Fact key={c.id} name={kindWord(c.kind)}>
								{c.display_name || c.name}
							</Fact>
						))}
						{item.requires
							.filter((r) => !came.some((c) => c.name === r.name))
							.map((r) => (
								<Fact key={`${r.kind}:${r.name}`} name={kindWord(r.kind)}>
									{r.name}
									{r.item_id === null && ', not found'}
								</Fact>
							))}
						{item.required_by.length > 0 && (
							<Fact name="Needed by">{item.required_by.map((r) => r.name).join(', ')}</Fact>
						)}
					</>
				)}
				<SideHeading>Version</SideHeading>
				<Fact name="In use">{item.version ?? '—'}</Fact>
				{item.latest_version && item.latest_version !== item.version && (
					<Fact name="Ready">{item.latest_version}</Fact>
				)}
				{installed && <Fact name="Installed">{installed}</Fact>}
			</div>
			{actions && (
				<div className="flex flex-none flex-wrap items-center gap-2 border-t border-border-soft px-5 py-3">
					<ActButton act={actions.handToChi} />
					<ActButton act={actions.remove} kind="quiet" />
				</div>
			)}
		</>
	);
}

// ─── Access ──────────────────────────────────────────────────────────────────

function AccessSection({ item }: { item: NgwaItem }) {
	const qc = useQueryClient();
	const [asking, setAsking] = useState<ConfirmRequest | null>(null);
	const [error, setError] = useState<string | null>(null);
	const name = item.display_name || item.name;
	// The host never evaluated this package (the headless daemon): what was
	// allowed is unknown, and there is nothing here to allow or take back.
	const notChecked = trustUnavailableReason(item.trust);
	const perms = item.trust.perms;
	const lines = permissionLines(perms);
	const none = perms ? notAskedFor(lines) : null;
	const waiting = item.trust.state === 'needs_approval';

	const grant = useMutation({
		mutationFn: () => pkgTrustGrant(item.id, item.version ?? '0.0.0'),
		onSuccess: () => void qc.invalidateQueries({ queryKey: ['ngwa'] }),
		onError: (e) => setError(errText(e)),
	});

	return (
		<section>
			<div className="flex flex-wrap items-center justify-between gap-2 pb-2">
				<h2 className={HEADING}>
					{notChecked ? 'What it asks for' : waiting ? 'What it asks for' : 'What it can do'}
				</h2>
				{!notChecked &&
					(waiting ? (
						<PanelButton kind="primary" disabled={grant.isPending || !perms} onClick={() => grant.mutate()}>
							{grant.isPending ? 'Allowing…' : 'Allow'}
						</PanelButton>
					) : (
						item.trust.state !== 'not_applicable' && (
							<PanelButton
								kind="outline"
								onClick={() =>
									setAsking({
										title: `Take back ${name}’s access?`,
										confirmLabel: 'Take back access',
										body: (
											<>
												<p>
													{name} stops at once, in every project. A session using it loses it while it is
													working.
												</p>
												<p>Your settings stay. You can allow it again from this page.</p>
											</>
										),
										run: () => pkgTrustRevoke(item.id),
									})
								}
							>
								Take back access…
							</PanelButton>
						)
					))}
			</div>
			{error && (
				<p role="alert" className="pb-2 text-[13px] text-[var(--danger-text)]">
					Not done: {error}
				</p>
			)}
			{notChecked && (
				<div className="pb-3">
					<Note data-trust-unavailable="" title={NOT_AVAILABLE_ON_SERVER_LABEL}>
						This server doesn’t check signatures or keep what you allowed. That doesn’t mean {name} is
						unsigned.{' '}
						{perms
							? 'Below is what it asks for.'
							: 'Its description couldn’t be read either, so we don’t know what it asks for.'}
					</Note>
				</div>
			)}
			{perms && lines.length > 0 && (
				<PermissionList
					lines={lines}
					data-perms-declared=""
					className="rounded-[var(--radius-lg)] border border-border bg-[var(--bg-surface)] px-4"
				/>
			)}
			{!perms && !notChecked && (
				<p className="text-[13px] text-muted-foreground">
					It couldn’t be read, so we don’t know what it asks for.
				</p>
			)}
			{none && (
				<p className="pt-2 text-[13px] text-muted-foreground" data-perms-none>
					{none}
				</p>
			)}
			<NgwaConfirmDialog
				request={asking}
				onClose={(r) => {
					setAsking(null);
					if (!r) return;
					setError(r.ok ? null : r.error);
					void qc.invalidateQueries({ queryKey: ['ngwa'] });
				}}
			/>
		</section>
	);
}

// ─── Settings ────────────────────────────────────────────────────────────────

function SettingsSection({ item }: { item: NgwaItem }) {
	const qc = useQueryClient();
	const settings = useQuery({
		queryKey: ['pkg', 'settings', item.id],
		queryFn: () => pkgSettingsGet(item.id),
	});
	const save = useMutation({
		mutationFn: ({ key, value }: { key: string; value: unknown }) =>
			pkgSettingsSet(item.id, key, value),
		onSettled: () => void qc.invalidateQueries({ queryKey: ['pkg', 'settings', item.id] }),
	});
	const fields = settings.data?.schema ?? [];
	if (settings.isLoading) {
		return (
			<p role="status" className="text-muted-foreground">
				Reading its settings…
			</p>
		);
	}
	if (settings.error) {
		return (
			<Note
				tone="danger"
				title="Couldn’t read its settings"
				actions={
					<PanelButton kind="outline" onClick={() => void settings.refetch()}>
						Try again
					</PanelButton>
				}
			>
				{errText(settings.error)}
			</Note>
		);
	}
	if (fields.length === 0) {
		return (
			<p className="text-muted-foreground" data-iempty>
				It has no settings.
			</p>
		);
	}
	return (
		<section className="max-w-[640px]">
			<h2 className="sr-only">Settings</h2>
			<p className="pb-3 text-[13px] text-muted-foreground">These apply in every project.</p>
			<div className="flex flex-col divide-y divide-border-soft">
				{fields.map((f) => (
					<SettingField
						key={f.key}
						field={f}
						value={settings.data?.values[f.key]}
						state={
							save.variables?.key !== f.key
								? null
								: save.isPending
									? 'Saving…'
									: save.isError
										? `Not saved: ${errText(save.error)}`
										: save.isSuccess
											? 'Saved'
											: null
						}
						failed={save.isError}
						onSave={(value) => save.mutate({ key: f.key, value })}
					/>
				))}
			</div>
		</section>
	);
}

/** Typed text is saved when you leave the field or press Enter, not on every
 *  letter; a switch saves at once. */
function SettingField({
	field,
	value,
	state,
	failed,
	onSave,
}: {
	field: PkgSettingsField;
	value: unknown;
	state: string | null;
	failed: boolean;
	onSave: (v: unknown) => void;
}) {
	const id = useId();
	const current = value ?? field.default ?? '';
	const stored = typeof current === 'object' ? JSON.stringify(current) : String(current);
	const [draft, setDraft] = useState(stored);
	useEffect(() => setDraft(stored), [stored]);
	const isBool = field.type === 'bool' || field.type === 'boolean';
	const isNumber = field.type === 'number';
	const invalid = isNumber && draft.trim() !== '' && !Number.isFinite(Number(draft));

	function commit() {
		if (draft === stored || invalid) return;
		// An emptied number is not zero.
		onSave(isNumber ? (draft.trim() === '' ? null : Number(draft)) : draft);
	}

	return (
		<div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2 py-3.5" data-setting={field.key}>
			<div className="flex min-w-0 flex-1 basis-52 flex-col gap-0.5">
				<label htmlFor={id} className="text-[13px] font-medium">
					{field.label || field.key}
				</label>
				{field.description && (
					<span className="text-xs text-muted-foreground" id={`${id}-about`}>
						{field.description}
					</span>
				)}
			</div>
			<div className="flex w-full max-w-72 flex-col gap-1">
				{isBool ? (
					<button
						id={id}
						type="button"
						role="switch"
						aria-checked={Boolean(current)}
						onClick={() => onSave(!current)}
						className={cn(
							'relative h-5 w-9 self-start rounded-full border border-[var(--edge)] transition-colors motion-reduce:transition-none',
							current ? 'bg-[var(--primary)]' : 'bg-[var(--bg-base)]',
							FOCUS
						)}
					>
						<span
							aria-hidden
							className={cn(
								'absolute top-0.5 h-3.5 w-3.5 rounded-full transition-[left] motion-reduce:transition-none',
								current ? 'left-[18px] bg-[var(--primary-fg)]' : 'left-0.5 bg-[var(--edge)]'
							)}
						/>
					</button>
				) : field.type === 'secret' ? (
					<div className="flex flex-wrap items-center gap-2">
						<span className="text-[13px] text-muted-foreground">Kept with your saved keys</span>
						<PanelButton id={id} kind="outline" onClick={() => goNgwa('/settings/secrets')}>
							Open saved keys
						</PanelButton>
					</div>
				) : (
					<input
						id={id}
						type="text"
						inputMode={isNumber ? 'decimal' : undefined}
						value={draft}
						aria-invalid={invalid || undefined}
						aria-describedby={field.description ? `${id}-about` : undefined}
						onChange={(e) => setDraft(e.target.value)}
						onBlur={commit}
						onKeyDown={(e) => {
							if (e.key === 'Enter') commit();
							if (e.key === 'Escape') setDraft(stored);
						}}
						className={cn(
							'h-[34px] w-full rounded-[var(--radius-sm)] border bg-[var(--bg-base)] px-2.5 text-[13px] text-foreground',
							invalid ? 'border-[var(--danger-mark)]' : 'border-[var(--edge)]',
							FOCUS
						)}
					/>
				)}
				{(invalid || state) && (
					<span
						role="status"
						className={cn(
							'text-xs',
							invalid || failed ? 'text-[var(--danger-text)]' : 'text-muted-foreground'
						)}
					>
						{invalid ? 'This has to be a number.' : state}
					</span>
				)}
			</div>
		</div>
	);
}

// ─── Files, use, versions, workflow, text, places ────────────────────────────

function FilesSection({ item, actions }: { item: NgwaItem; actions?: NgwaItemActionSet }) {
	return item.install_path ? (
		<section className="flex flex-col items-start gap-3">
			<div>
				<h2 className={HEADING}>Its folder</h2>
				<code className="font-mono text-xs [overflow-wrap:anywhere]">{item.install_path}</code>
			</div>
			{actions && <ActButton act={actions.openFolder} />}
		</section>
	) : (
		<p className="text-muted-foreground">It has no folder of its own.</p>
	);
}

function UseSection({ item }: { item: NgwaItem }) {
	const u = item.usage;
	const sessions = (n: number | null | undefined) =>
		n == null ? '—' : `${n} ${n === 1 ? 'session' : 'sessions'}`;
	return (
		<section className="max-w-[440px]">
			<h2 className={cn(HEADING, 'pb-1')}>How much it is used</h2>
			<Fact name="Last 7 days">{sessions(u?.count_7d)}</Fact>
			<Fact name="Last 30 days">{sessions(u?.count_30d)}</Fact>
			<Fact name="Tokens, last 30 days">{u?.tokens_30d?.toLocaleString() ?? '—'}</Fact>
			<Fact name="Last used">
				{u?.last_used_ms ? new Date(u.last_used_ms).toLocaleString() : '—'}
			</Fact>
			<p className="pt-2 text-xs text-muted-foreground">
				Read from your sessions’ transcripts. A dash means it isn’t recorded for this kind of thing.
			</p>
		</section>
	);
}

function VersionsSection({ item, update }: { item: NgwaItem; update?: NgwaAct }) {
	const ready = update !== undefined && update.disabledReason === undefined;
	return (
		<section className="max-w-[440px]">
			<h2 className={cn(HEADING, 'pb-1')}>Versions</h2>
			{ready && (
				<div className="flex items-center justify-between gap-3 py-1">
					<span className="text-muted-foreground">{item.latest_version ?? 'A newer one'}</span>
					<ActButton act={update} kind="primary" />
				</div>
			)}
			<Fact name={item.version ?? 'Version not known'}>In use</Fact>
			{!ready && update?.disabledReason && (
				<p className="pt-2 text-xs text-muted-foreground">{update.disabledReason}.</p>
			)}
		</section>
	);
}

function FlowSection({ graphs, isLoading }: { graphs: WorkflowGraph[]; isLoading: boolean }) {
	const [picked, setPicked] = useState<string | null>(null);
	if (isLoading) {
		return (
			<p role="status" className="text-muted-foreground">
				Reading its workflow…
			</p>
		);
	}
	if (graphs.length === 0) {
		return (
			<p className="text-muted-foreground" data-iempty>
				It doesn’t describe a workflow.
			</p>
		);
	}
	return (
		<section data-testid="ngwa-flow-tab" className="flex flex-col gap-4">
			{graphs.map((g) => (
				<div key={g.id} className="flex flex-col gap-2">
					<h2 className={HEADING}>{g.title}</h2>
					<NgwaFlowRenderer graph={g} activeNodeId={picked} onSelectNode={setPicked} />
				</div>
			))}
		</section>
	);
}

function TextSection({ path }: { path: string }) {
	const file = useQuery({
		queryKey: ['ngwa', 'primitive-file', path],
		queryFn: () => claudeConfigReadFile(path),
		staleTime: 0,
	});
	return (
		<section className="flex min-w-0 flex-col gap-2">
			<code className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{path}</code>
			{file.isLoading && (
				<p role="status" className="text-muted-foreground">
					Reading the file…
				</p>
			)}
			{file.error && (
				<Note tone="danger" title="Couldn’t read this file">
					{errText(file.error)}
				</Note>
			)}
			{file.data !== undefined && !file.error && (
				<pre
					data-primitive-file
					className="overflow-x-auto whitespace-pre-wrap rounded-[var(--radius-sm)] border border-border bg-[var(--bg-surface)] p-4 font-mono text-xs [overflow-wrap:anywhere]"
				>
					{file.data || 'This file is empty.'}
				</pre>
			)}
		</section>
	);
}

/** Every place it is on disk, and which engine reads it there. */
function PlacesSection({ row, nameOf }: { row: EquipRow; nameOf: (id: string) => string }) {
	const places = row.copies.flatMap((c) => c.placements);
	const wrap = (children: ReactNode) => (
		<section>
			<h2 className={cn(HEADING, 'pb-1')}>Where it is</h2>
			{children}
		</section>
	);
	if (places.length === 0) {
		return wrap(<p className="text-muted-foreground">No copy of it was found on disk.</p>);
	}
	return wrap(
		<ul className="divide-y divide-border-soft">
			{places.map((p) => (
				<li
					key={`${p.engine}:${p.path}`}
					className="flex flex-wrap items-baseline justify-between gap-x-4 py-2.5"
				>
					<span className="flex min-w-0 flex-col gap-0.5">
						<span className="font-medium">
							{engineName(p.engine)},{' '}
							{p.scope.kind === 'personal' ? 'every project' : nameOf(p.scope.project_id)}
						</span>
						<code className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
							{p.path}
						</code>
					</span>
					<span className="text-xs text-muted-foreground">
						{!p.present
							? 'missing'
							: p.overridden_by
								? 'hidden by a project’s copy'
								: p.link_target
									? 'a link'
									: 'a copy'}
					</span>
				</li>
			))}
		</ul>
	);
}

/** An item's address, for links from other pages. */
export { itemPath };
