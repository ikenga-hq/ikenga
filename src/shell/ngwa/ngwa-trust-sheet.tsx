// Ngwa Trust Review Sheet (WP-18 / locked design D-07).
//
// Displays permission consent review, update diff, or violation inspection:
// - Mode 'review': everything it asks for, before it may run
// - Mode 'update': only what the new version asks for on top
// - Mode 'violation': the one thing it was stopped from doing
// - Mode 'project-actions' (WP-53, G-ACTIONS §8.3): a project's untrusted
//   actions with their exact `run` text, and — DEC-65 — its held keybindings
//   with key and command; Trust pins exactly what was shown through WP-50's
//   `actions_trust_grant`. Rendered by `ProjectActionsTrustSheet` below; the
//   package modes are unchanged.
//
// G-ACCESS §5.8 (G-62, WP-75): on a server with accounts (`access_status.
// tier === 't1'`) the package sheet splits the trust question in two:
// "Operator policy" (read-only — may this principal install here at all:
// kernel pkgs are operator-installed, a vault item needs `install` in this
// context) above "Your trust" (the existing per-item prompt, whose records
// live in the principal's own child). The desktop (T0) sheet is unchanged.
//
// The four kinds that need approval (shell_execute, fs_write_outside_sandbox,
// net, vault_keys) are put in words by `lib/ngwa/permission-words`.

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Lock, Shield, Terminal, X } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { NgwaItem } from '@ikenga/contract';
import { pkgTrustGrant, pkgTrustRevoke } from '@/lib/tauri-cmd';
import { publisherName, trustUnavailableReason } from '@/lib/ngwa/enrichment';
import {
	attemptWords,
	lineFromText,
	notAskedFor,
	permissionLines,
} from '@/lib/ngwa/permission-words';
import { NOT_AVAILABLE_ON_SERVER_LABEL } from '@/lib/transport/unavailable';
import {
	actionsTrustStatus,
	readActionsFiles,
	watchActionsFiles,
	type ActionTrust,
	type ActionsTrustStatus,
	type KeybindingRule,
} from '@/lib/actions/client';
import { bindingsHash, trustShown, untrustedActions } from '@/lib/actions/runner/trust';
import { type AccessStatus, accessStatus } from '@/lib/access/client';
import { TIER_WORDS } from '@/lib/access/words';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { PermissionList } from './permission-list';
import { SheetFrame } from './sheet-frame';
import './ngwa.css';

export type TrustSheetMode = 'review' | 'update' | 'violation' | 'project-actions';

/** `project-actions` mode (WP-53): which project, and which refused
 *  action(s) to put first. Matches the runner's `TrustSheetRequest`. */
export interface ProjectActionsTrustTarget {
	projectId: string | null;
	projectName?: string | null;
	actionIds?: string[];
}

export interface NgwaTrustSheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	item: NgwaItem | null;
	mode?: TrustSheetMode;
	priorVersion?: string | null;
	addedPermissions?: string[];
	violationScopeKind?: string | null;
	violationTarget?: string | null;
	/** Violation mode only: grant just the violating line instead of the
	 *  pkg-wide sensitive-perms set (WP-45 "Allow host…" →
	 *  `pkg_webview_allow_origin`). The sheet then shows only that line, hides
	 *  "Revoke trust", and its primary button runs `run`. */
	violationGrant?: { label: string; pendingLabel: string; run: () => Promise<void> };
	/** Required in `project-actions` mode (`item` is ignored there). */
	projectActions?: ProjectActionsTrustTarget;
	onApproved?: () => void;
	onDenied?: () => void;
}

export function NgwaTrustSheet(props: NgwaTrustSheetProps) {
	if (props.mode === 'project-actions') {
		if (!props.open || !props.projectActions) return null;
		return (
			<ProjectActionsTrustSheet
				target={props.projectActions}
				onOpenChange={props.onOpenChange}
				onApproved={props.onApproved}
			/>
		);
	}
	return <PkgTrustSheet {...props} />;
}

/** The read-only "Operator policy" lines for `item` in this context
 *  (§5.8), or `null` off a T1 server (the desktop sheet is unchanged). */
export function operatorPolicy(
	item: Pick<NgwaItem, 'id'>,
	status: AccessStatus | null | undefined
): { kernel: boolean; canInstall: boolean; line: string } | null {
	if (!status || status.tier !== 't1') return null;
	// Kernel pkgs carry their manifest id; vault items are `${kind}:${scope}:${name}`.
	const kernel = !item.id.includes(':');
	if (kernel) {
		return {
			kernel,
			canInstall: false,
			line: 'Whoever runs this server installs packages. Ask them to add or remove it.',
		};
	}
	const canInstall = status.caps.includes('install');
	if (canInstall) {
		return {
			kernel,
			canInstall,
			line: status.share
				? `You may add or remove it in ${status.share.projectName}, for that project only.`
				: 'You may add or remove it in your own workspace.',
		};
	}
	return {
		kernel,
		canInstall,
		line: status.share
			? `Your role in ${status.share.projectName} can't install packages.`
			: `This device can’t install packages. It is set to ${TIER_WORDS[status.credential.tier].label}.`,
	};
}

function OperatorPolicyBlock({ item }: { item: NgwaItem }) {
	const status = useQuery({
		queryKey: ['access', 'status'],
		queryFn: () => accessStatus(),
		staleTime: 30_000,
		retry: false,
	});
	const policy = operatorPolicy(item, status.data);
	if (!policy) return null;
	return (
		<section data-trust-split="operator" aria-label="What this server allows" className="pb-4">
			<h3 className="pb-1 text-sm font-semibold">What this server allows</h3>
			<p className="flex items-start gap-2 text-[13px] text-muted-foreground">
				<Lock aria-hidden className="mt-0.5 h-3.5 w-3.5 flex-none" />
				{policy.line}
			</p>
			<h3 className="pt-4 text-sm font-semibold">What you allow</h3>
		</section>
	);
}

/** The words of the sheet, for what it is asking. */
function sheetWords(
	mode: TrustSheetMode,
	item: NgwaItem,
	priorVersion: string | null | undefined
): { title: string; yes: string; busy: string; no: string } {
	const name = item.display_name || item.name;
	switch (mode) {
		case 'update':
			return {
				title: `Update ${name}${item.version ? ` to ${item.version}` : ''}?`,
				yes: 'Allow and update',
				busy: 'Updating…',
				no: priorVersion ? `Stay on ${priorVersion}` : 'Cancel',
			};
		case 'violation':
			return {
				title: `${name} tried something it may not`,
				yes: 'Allow it',
				busy: 'Allowing…',
				no: 'Cancel',
			};
		default:
			return {
				title: `Allow ${name} to run?`,
				yes: 'Allow',
				busy: 'Allowing…',
				no: 'Cancel',
			};
	}
}

function PkgTrustSheet({
	open,
	onOpenChange,
	item,
	mode = 'review',
	priorVersion,
	addedPermissions = [],
	violationScopeKind,
	violationTarget,
	violationGrant,
	onApproved,
	onDenied,
}: NgwaTrustSheetProps) {
	const scopedGrant = mode === 'violation' ? violationGrant : undefined;
	const qc = useQueryClient();
	const [actionError, setActionError] = useState<string | null>(null);

	const grantMutation = useMutation({
		mutationFn: async () => {
			if (!item) return;
			if (scopedGrant) {
				await scopedGrant.run();
				return;
			}
			await pkgTrustGrant(item.id, item.version ?? '0.0.0');
		},
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: ['ngwa'] });
			onApproved?.();
			onOpenChange(false);
		},
		onError: (err: Error) => {
			setActionError(err.message);
		},
	});

	const revokeMutation = useMutation({
		mutationFn: async () => {
			if (!item) return;
			await pkgTrustRevoke(item.id);
		},
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: ['ngwa'] });
			onDenied?.();
			onOpenChange(false);
		},
		onError: (err: Error) => {
			setActionError(err.message);
		},
	});

	if (!open || !item) return null;

	const name = item.display_name || item.name;
	const perms = item.trust.perms;
	const lines = permissionLines(perms);
	const none = perms ? notAskedFor(lines) : null;
	const added = addedPermissions.map(lineFromText);
	// A kernel pkg is code-bearing — it has a page or a process of its own, the
	// thing that can reach the web — where a vault item (id with a `:`) is a
	// skill/command/agent with none. Drives the web-access note on the list.
	const kernel = !item.id.includes(':');
	// The host does not evaluate trust at all (the headless daemon): nothing
	// here can be granted or revoked, and `perms` is only what the manifest
	// declares (null when it could not be read) — never "none requested".
	const trustUnavailable = trustUnavailableReason(item.trust);
	const grantBlocked = trustUnavailable
		? `${NOT_AVAILABLE_ON_SERVER_LABEL}: what a package may do can’t be changed here`
		: mode !== 'update' && !scopedGrant && !perms
			? 'What it asks for couldn’t be read, so it can’t be allowed yet'
			: null;
	const allowed = item.trust.state === 'granted' || item.trust.state === 'auto_granted';
	const words = sheetWords(mode, item, priorVersion);
	const title = mode === 'review' && allowed ? `What ${name} can do` : words.title;
	const about = [
		publisherName(item) ? `By ${publisherName(item)}` : null,
		trustUnavailable ? null : item.trust.signed ? 'signed' : 'unsigned',
		mode === 'update'
			? priorVersion && `you have ${priorVersion}`
			: item.version && `version ${item.version}`,
	].filter(Boolean);

	return (
		<SheetFrame
			title={title}
			subtitle={mode === 'review' ? item.description : null}
			about={about.join(' · ')}
			error={actionError}
			onClose={() => onOpenChange(false)}
			data-trust-unavailable={trustUnavailable ? '' : undefined}
			foot={
				trustUnavailable
					? null
					: scopedGrant
						? 'Only this is added. Nothing else changes.'
						: 'You can take this back in Ngwa.'
			}
			buttons={
				<>
					<PanelButton kind="outline" onClick={() => onOpenChange(false)}>
						{words.no}
					</PanelButton>
					{!scopedGrant && !trustUnavailable && allowed && (
						<PanelButton
							kind="outline"
							disabled={revokeMutation.isPending}
							onClick={() => revokeMutation.mutate()}
						>
							{revokeMutation.isPending ? 'Taking it back…' : 'Take back access'}
						</PanelButton>
					)}
					<PanelButton
						kind="primary"
						data-act="grant"
						disabled={grantMutation.isPending || grantBlocked !== null}
						title={grantBlocked ?? undefined}
						onClick={() => grantMutation.mutate()}
					>
						{grantMutation.isPending
							? (scopedGrant?.pendingLabel ?? words.busy)
							: (scopedGrant?.label ?? words.yes)}
					</PanelButton>
				</>
			}
		>
			<OperatorPolicyBlock item={item} />

			{mode === 'update' && added.length > 0 && (
				<section aria-labelledby="trust-new">
					<h3 id="trust-new" className="pb-1 text-sm font-semibold">
						New in this version
					</h3>
					<PermissionList lines={added} fresh hasPageOrProcess={kernel} />
					{lines.length > 0 && (
						<p className="pt-2 text-[13px] text-muted-foreground">
							What you already allow stays the same.
						</p>
					)}
				</section>
			)}

			{mode === 'violation' && (
				<section data-violation-target="">
					<p className="pb-1 text-[13px]">
						It tried to {attemptWords(violationScopeKind || '')}. It hasn’t been allowed to, so Ikenga
						stopped it.
					</p>
					{violationTarget && (
						<code className="font-mono text-xs [overflow-wrap:anywhere]">{violationTarget}</code>
					)}
				</section>
			)}

			{trustUnavailable && (
				<p className="pb-3 text-[13px] text-muted-foreground" data-trust-unavailable-note>
					<b className="text-foreground">{NOT_AVAILABLE_ON_SERVER_LABEL}.</b> This server doesn’t check
					signatures or keep what you allowed, so nothing can be allowed or taken back here. That
					doesn’t mean {name} is unsigned.{' '}
					{perms
						? 'Below is what it asks for.'
						: 'Its description couldn’t be read either, so we don’t know what it asks for.'}
				</p>
			)}

			{mode !== 'update' && !scopedGrant && (perms || !trustUnavailable) && (
				<section aria-labelledby="trust-can" className={mode === 'violation' ? 'pt-4' : undefined}>
					{lines.length > 0 && (
						<h3 id="trust-can" className="pb-1 text-sm font-semibold">
							{trustUnavailable
								? 'It asks to'
								: mode === 'violation'
									? 'It may already'
									: 'It will be able to'}
						</h3>
					)}
					{!perms ? (
						<p className="text-[13px] text-muted-foreground">
							We couldn’t read what it asks for, so it can’t be allowed yet.
						</p>
					) : (
						<PermissionList lines={lines} hasPageOrProcess={kernel} />
					)}
					{none && <p className="pt-2 text-[13px] text-muted-foreground">{none}</p>}
				</section>
			)}
		</SheetFrame>
	);
}

// ─── project-actions mode (WP-53 · DEC-55 · DEC-65) ─────────────────────────

/** The one-line "what runs" headline; the full `run` JSON is shown below it. */
export function runHeadline(entry: Pick<ActionTrust, 'kind' | 'run'>): string {
	const run = entry.run;
	switch (run.kind) {
		case 'shell':
			return run.command;
		case 'iyke':
			return `${run.method ?? 'POST'} ${run.route}`;
		case 'skill':
			return `skill ${run.skill}`;
		case 'workflow':
			return `workflow ${run.workflow}`;
		case 'chi':
			return run.prompt;
		case 'open':
			return run.url;
	}
}

export function bindingLine(rule: KeybindingRule): string {
	const parts = [rule.key, '→', rule.command.startsWith('-') ? `unbind ${rule.command.slice(1)}` : rule.command];
	if (rule.when) parts.push(`when ${rule.when}`);
	if (rule.platform) parts.push(`(${rule.platform} only)`);
	return parts.join(' ');
}

interface ProjectTrustData {
	status: ActionsTrustStatus;
	/** The project's rules, as held (DEC-65). */
	bindings: KeybindingRule[];
	/** The rules shown hash to the pin `status` offers (else they moved). */
	bindingsMatch: boolean;
}

async function loadProjectTrust(projectId: string | null): Promise<ProjectTrustData> {
	// Status first, then the file: if the file moves in between, the shown
	// rules no longer hash to `status.keybindings.hash` and trusting them is
	// disabled (and the grant itself refuses a stale hash).
	const status = await actionsTrustStatus(projectId);
	const files = await readActionsFiles(projectId);
	const bindings = files.project?.keybindings.document?.bindings ?? [];
	const shown = await bindingsHash(bindings);
	return { status, bindings, bindingsMatch: shown === status.keybindings.hash };
}

function ProjectActionsTrustSheet({
	target,
	onOpenChange,
	onApproved,
}: {
	target: ProjectActionsTrustTarget;
	onOpenChange: (open: boolean) => void;
	onApproved?: () => void;
}) {
	const qc = useQueryClient();
	const queryKey = ['actions', 'trust-sheet', target.projectId ?? null] as const;
	const query = useQuery({ queryKey, queryFn: () => loadProjectTrust(target.projectId ?? null) });
	// Only the refused action(s) that opened the sheet start checked; every
	// other untrusted action and the held keybindings are opt-in.
	const [selected, setSelected] = useState<Set<string>>(() => new Set(target.actionIds ?? []));
	const [skipKeybindings, setSkipKeybindings] = useState(true);
	const [actionError, setActionError] = useState<string | null>(null);

	// A file edit or a trust change elsewhere re-reads what is shown.
	useEffect(() => {
		let stop: (() => void) | null = null;
		let live = true;
		void watchActionsFiles(() => {
			void qc.invalidateQueries({ queryKey: ['actions', 'trust-sheet', target.projectId ?? null] });
		}).then((unlisten) => {
			if (live) stop = unlisten;
			else unlisten();
		});
		return () => {
			live = false;
			stop?.();
		};
	}, [qc, target.projectId]);

	const data = query.data;
	const pending = useMemo(() => {
		if (!data) return [];
		const focus = new Set(target.actionIds ?? []);
		const list = untrustedActions(data.status);
		return [...list.filter((e) => focus.has(e.id)), ...list.filter((e) => !focus.has(e.id))];
	}, [data, target.actionIds]);
	const kb = data?.status.keybindings;
	const keybindingsHeld = kb?.state === 'untrusted' || kb?.state === 'changed';

	const grant = useMutation({
		mutationFn: async () => {
			if (!data) return;
			const actions = pending.filter((entry) => selected.has(entry.id));
			const keybindingsHash =
				keybindingsHeld && !skipKeybindings && data.bindingsMatch ? (kb?.hash ?? null) : null;
			await trustShown(target.projectId ?? null, { actions, keybindingsHash });
		},
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: ['actions'] });
			onApproved?.();
			onOpenChange(false);
		},
		onError: (err: Error) => {
			setActionError(err.message);
			void qc.invalidateQueries({ queryKey });
		},
	});

	const chosenActions = pending.filter((entry) => selected.has(entry.id)).length;
	const chosenKeybindings = keybindingsHeld && !skipKeybindings && Boolean(data?.bindingsMatch);
	const nothingChosen = chosenActions === 0 && !chosenKeybindings;
	const title = target.projectName ? `Trust project actions · ${target.projectName}` : 'Trust project actions';

	return (
		<div className="trust-overlay" role="dialog" aria-modal="true" aria-labelledby="trust-sheet-title">
			<div className="trust-sheet" data-mode="project-actions">
				<header className="trust-head">
					<div className="flex items-center gap-2">
						<div className="mark">
							<Shield className="h-5 w-5 text-primary" />
						</div>
						<div>
							<h2 id="trust-sheet-title" className="text-base font-semibold">
								{title}
							</h2>
							<div className="text-xs text-muted-foreground mt-0.5">
								{data ? <span className="mono">{data.status.projectRoot}</span> : 'Loading…'}
							</div>
						</div>
					</div>
					<button
						type="button"
						className="btn ghost icon-only"
						onClick={() => onOpenChange(false)}
						aria-label="Close sheet"
					>
						<X className="h-4 w-4" />
					</button>
				</header>

				<div className="trust-body sc">
					{(actionError || query.error) && (
						<div className="p-3 mb-3 bg-destructive/10 border border-destructive/30 rounded text-destructive text-xs">
							{actionError ?? (query.error instanceof Error ? query.error.message : String(query.error))}
						</div>
					)}

					{data && (data.status.actionsError || data.status.keybindingsError) && (
						<div className="p-3 mb-3 bg-warning-soft border border-warning-soft rounded flex items-start gap-2 text-xs">
							<AlertTriangle className="h-4 w-4 text-warning flex-none mt-0.5" />
							<div>
								{data.status.actionsError && <p>actions.json: {data.status.actionsError}</p>}
								{data.status.keybindingsError && <p>keybindings.json: {data.status.keybindingsError}</p>}
								{(data.status.actionsStale || data.status.keybindingsStale) && (
									<p className="mt-1">Showing the last valid version, which is the one in force.</p>
								)}
							</div>
						</div>
					)}

					{data && (
						<div className="mb-4">
							<div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
								Actions waiting for trust ({pending.length})
							</div>
							{pending.length === 0 ? (
								<div className="p-3 text-xs text-muted-foreground bg-muted/20 rounded border border-border">
									Every shell, iyke, skill and workflow action in this project is trusted.
								</div>
							) : (
								<div className="space-y-2">
									{pending.map((entry) => (
										<div
											key={entry.id}
											className="prow2 sensitive items-start"
											data-action-id={entry.id}
										>
											<input
												type="checkbox"
												className="mt-1"
												checked={selected.has(entry.id)}
												onChange={(e) => {
													const next = new Set(selected);
													if (e.target.checked) next.add(entry.id);
													else next.delete(entry.id);
													setSelected(next);
												}}
												aria-label={`Trust ${entry.name ?? entry.id}`}
											/>
											<Terminal className="h-4 w-4 flex-none mt-0.5" />
											<span className="pt min-w-0">
												<span className="p1">
													{entry.name ?? entry.id} · <span className="mono">{entry.id}</span> · {entry.kind}{' '}
													<b className={`badge t-${entry.state === 'changed' ? 'changed' : 'untrusted'}`}>
														{entry.state === 'changed' ? 'changed since trusted' : 'new'}
													</b>
												</span>
												<span className="p2 mono break-all">{runHeadline(entry)}</span>
												<pre className="mono text-[11px] mt-1 p-2 rounded border border-border bg-background/80 whitespace-pre-wrap break-all">
													{JSON.stringify(entry.run, null, 2)}
												</pre>
											</span>
										</div>
									))}
								</div>
							)}
						</div>
					)}

					{data && keybindingsHeld && (
						<div className="mb-4">
							<div className="text-xs font-semibold uppercase tracking-wider text-warning mb-2">
								Keybindings held until trusted ({data.bindings.length})
							</div>
							<div className="prow2 sensitive items-start" data-held-keybindings="">
								<input
									type="checkbox"
									className="mt-1"
									checked={!skipKeybindings && data.bindingsMatch}
									disabled={!data.bindingsMatch}
									onChange={(e) => setSkipKeybindings(!e.target.checked)}
									aria-label="Trust these keybindings"
								/>
								<Lock className="h-4 w-4 flex-none mt-0.5" />
								<span className="pt min-w-0">
									<span className="p1">
										.ikenga/keybindings.json{' '}
										<b className={`badge t-${kb?.state === 'changed' ? 'changed' : 'untrusted'}`}>
											{kb?.state === 'changed' ? 'changed since trusted' : 'new'}
										</b>
									</span>
									<span className="p2">
										{data.bindingsMatch
											? 'Until trusted these rules fire nothing and unbind nothing.'
											: 'The file changed while this sheet loaded — reopen it to review the current rules.'}
									</span>
									<ul className="mono text-[11px] mt-1 space-y-0.5">
										{data.bindings.map((rule, index) => (
											<li key={`${index}:${rule.key}:${rule.command}`} className="break-all">
												{bindingLine(rule)}
											</li>
										))}
									</ul>
								</span>
							</div>
						</div>
					)}

					<div className="text-xs text-muted-foreground bg-muted/20 p-2.5 rounded border border-border">
						<Shield className="h-3.5 w-3.5 inline mr-1 text-primary" />
						Trust is pinned to exactly the text above and kept outside the project folder. Any later edit
						asks again. Trusting keybindings does not trust actions, and the reverse.
					</div>
				</div>

				<footer className="trust-foot">
					<button type="button" className="btn ghost" onClick={() => onOpenChange(false)}>
						Cancel
					</button>
					<button
						type="button"
						className="btn primary"
						disabled={!data || nothingChosen || grant.isPending}
						onClick={() => {
							setActionError(null);
							grant.mutate();
						}}
					>
						<Check className="h-3.5 w-3.5 mr-1" />
						{grant.isPending ? 'Trusting…' : 'Trust'}
					</button>
				</footer>
			</div>
		</div>
	);
}
