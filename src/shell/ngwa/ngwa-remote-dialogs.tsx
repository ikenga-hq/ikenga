// R57 · Installed: Update and Remove for vault-managed git / npx items
// (frame-workbench-v4.html, `R57 · UPDATE` and `R57 · REMOVE`).
//
// Only an item with a vault-managed remote record (`managed` and source git /
// npx) reaches these; every other item keeps the locked D-02 Update / Remove.
//
//   Update… — both SHAs, the atomic-swap sentence, a trust line for a source
//             outside the signed catalog, the auto-update opt-in, then
//             `obaUpdate(kind, name, {sha})`: exactly the SHA shown is fetched
//             (never HEAD). A pin mismatch is refused with nothing written.
//   Remove… — checking (dependents read from disk) → Linked into · Required
//             by · Vault copy · What to do: unlink N and delete | relink to
//             another copy, then delete | forget (keep every file). None of
//             them offers Undo; the status line says what happened.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import type { NgwaItem } from '@ikenga/contract';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/components/ui/utils';
import { shortSha } from '@/lib/registry/primitives';
import {
	isObaPinMismatch,
	obaDependents,
	obaForget,
	obaRelinkDependents,
	obaSafeDelete,
	obaSetAutoUpdate,
	obaUnlinkOne,
	obaUpdate,
	type ClaudeStoreKind,
	type ObaPin,
	type ObaRelinkRow,
} from '@/lib/tauri-cmd';
import { open as openDialog } from '@/lib/transport/dialog-shim';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { errText, isDirKind, samePath, scopeKeyOf } from './ngwa-scope-model';

/** What the vault records about a git / npx item. */
export interface NgwaRemoteRecord {
	kind: ClaudeStoreKind;
	name: string;
	source: 'git' | 'npx';
	url: string;
	/** The resolved SHA (or npm version) installed now. */
	sha: string | null;
	/** The requested git ref; null = the default branch. */
	ref: string | null;
	fromCatalog: boolean;
	/** Installed against a reviewed pin (N-C). */
	pinned: boolean;
	hash: string | null;
	autoUpdate: boolean;
	/** The real master — the vault copy. */
	master: string | null;
	/** Last resolve, epoch ms. */
	resolvedAtMs: number | null;
	/** The signed catalog's pin for it, when it came from the catalog and the
	 *  catalog pins it. Updates then move only to this pin. */
	catalogPin: ObaPin | null;
	/** With a catalog pin: the installed copy is behind it (pure comparison). */
	catalogBehind: boolean;
	/** Links into the vault copy the snapshot saw (the Update confirm's count). */
	links: number;
}

export interface RemoteUpdateRequest {
	item: NgwaItem;
	record: NgwaRemoteRecord;
	/** What Update fetches: the SHA shown (and, from the catalog, its hash). */
	target: ObaPin & { sha: string | null };
	/** The number of links that keep pointing at the vault copy. */
	links: number;
}

export interface RemoteRemoveRequest {
	item: NgwaItem;
	record: NgwaRemoteRecord;
}

export type RemoteDialogResult = { ok: true; text: string } | { ok: false; text: string } | null;

const FRAME =
	'flex max-h-[85vh] flex-col gap-0 overflow-hidden border-[var(--edge)] bg-[var(--bg-surface)] p-0';

function when(ms: number | null): string {
	if (!ms) return 'a time that wasn’t recorded';
	return new Date(ms).toLocaleDateString(undefined, {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
	});
}

// ─── Update ──────────────────────────────────────────────────────────────────

export function RemoteUpdateDialog({
	request,
	onClose,
	onChanged,
	onRecheck,
}: {
	request: RemoteUpdateRequest | null;
	onClose: (result: RemoteDialogResult) => void;
	/** Invalidate whatever reads the vault (after a write, worked or not). */
	onChanged: () => void;
	/** After a pin mismatch: ask the remote (or the catalog) again. */
	onRecheck: (record: NgwaRemoteRecord) => void;
}) {
	return (
		<Dialog
			open={request !== null}
			onOpenChange={(o) => {
				if (!o) onClose(null);
			}}
		>
			{request && (
				<RemoteUpdateBody
					key={`${request.record.kind}:${request.record.name}`}
					request={request}
					onClose={onClose}
					onChanged={onChanged}
					onRecheck={onRecheck}
				/>
			)}
		</Dialog>
	);
}

function RemoteUpdateBody({
	request,
	onClose,
	onChanged,
	onRecheck,
}: {
	request: RemoteUpdateRequest;
	onClose: (result: RemoteDialogResult) => void;
	onChanged: () => void;
	onRecheck: (record: NgwaRemoteRecord) => void;
}) {
	const { item, record: R, target, links } = request;
	const a = shortSha(R.sha);
	const b = shortSha(target.sha ?? null);
	const [auto, setAuto] = useState(R.autoUpdate);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<{ text: string; mismatch: boolean } | null>(null);
	const label = item.display_name || item.name;

	async function toggleAuto(v: boolean) {
		setAuto(v);
		try {
			await obaSetAutoUpdate(R.kind, R.name, v);
			onChanged();
		} catch (e) {
			setAuto(!v);
			setError({ text: `That wasn’t changed: ${errText(e)}`, mismatch: false });
		}
	}

	async function run() {
		setBusy(true);
		setError(null);
		try {
			await obaUpdate(R.kind, R.name, target);
			onClose({
				ok: true,
				text: `Updated ${label} from ${a} to ${b}, everywhere it is used`,
			});
		} catch (e) {
			setError({ text: errText(e), mismatch: isObaPinMismatch(e) });
		} finally {
			setBusy(false);
			onChanged();
		}
	}

	return (
		<DialogContent
			data-ngwa-confirm
			data-ngwa-remote
			data-remote-update
			showCloseButton={false}
			className={FRAME}
		>
			<DialogHeader className="min-h-0 gap-3 overflow-y-auto px-5 pb-4 pt-5 text-left">
				<DialogTitle className="text-xl font-medium leading-tight [font-family:var(--font-display)]">
					Update {label} to {b}?
				</DialogTitle>
				<DialogDescription asChild>
					<div className="ngwa-confirm-body">
						<p data-swap>
							If the new version can’t be fetched, you stay on <b>{a}</b>.
						</p>
						<dl className="facts">
							<div>
								<dt>You have</dt>
								<dd>
									<code>{a}</code>, since {when(R.resolvedAtMs)}
								</dd>
							</div>
							<div>
								<dt>{R.catalogPin ? 'In the Store’s list' : 'There now'}</dt>
								<dd>
									<code>{b}</code>
									{!R.catalogPin && R.ref && `, on ${R.ref}`}
								</dd>
							</div>
							<div>
								<dt>From</dt>
								<dd>
									<code>{R.url}</code>
								</dd>
							</div>
							<div>
								<dt>Used in</dt>
								<dd>{links === 1 ? '1 place' : `${links} places`}, all updated together</dd>
							</div>
						</dl>
						{!R.fromCatalog && (
							<p className="warn" data-trust-line>
								It isn’t in the Store’s list, so nobody but you has looked at what changed between {a}{' '}
								and {b}.
							</p>
						)}
						<label className="ackrow">
							<input
								type="checkbox"
								data-auto
								checked={auto}
								disabled={busy}
								onChange={(e) => void toggleAuto(e.target.checked)}
							/>
							<span>
								Keep {label} up to date by itself from now on.
							</span>
						</label>
						{error && (
							<p className="bad" role="alert" data-update-error>
								{error.mismatch ? (
									<>
										It changed again since you looked, so nothing was installed and you are still on {a}.
										Check again to see what is there now.{' '}
									</>
								) : (
									'Not updated. '
								)}
								<code>{error.text}</code>
							</p>
						)}
					</div>
				</DialogDescription>
			</DialogHeader>
			<DialogFooter className="flex-row justify-end gap-2 border-t border-border-soft px-5 py-3">
				<PanelButton kind="outline" disabled={busy} onClick={() => onClose(null)}>
					Stay on {a}
				</PanelButton>
				{error?.mismatch ? (
					<PanelButton
						kind="primary"
						data-recheck=""
						onClick={() => {
							onRecheck(R);
							onClose(null);
						}}
					>
						Check again
					</PanelButton>
				) : (
					<PanelButton
						kind="primary"
						disabled={busy}
						aria-busy={busy || undefined}
						onClick={() => void run()}
					>
						{busy ? 'Updating…' : 'Update'}
					</PanelButton>
				)}
			</DialogFooter>
		</DialogContent>
	);
}

// ─── Remove ──────────────────────────────────────────────────────────────────

type Choice = 'unlink' | 'relink' | 'forget';

/** A same-named copy elsewhere on disk that links could point at instead. */
export interface RelinkCandidate {
	path: string;
	label: string;
}

/**
 * The copies a Relink could move links to: the same kind+name placed in
 * another scope as a real folder / file (not a link into the vault).
 */
export function relinkCandidates(
	items: readonly NgwaItem[],
	record: NgwaRemoteRecord,
	scopeLabel: (key: string) => string,
	target: (p: NgwaItem['placements'][number]) => string
): RelinkCandidate[] {
	const out: RelinkCandidate[] = [];
	for (const it of items) {
		if (it.name !== record.name) continue;
		for (const p of it.placements) {
			if (p.engine !== 'claude' || !p.present || p.in_store || p.link_target) continue;
			const path = target(p);
			if (record.master && samePath(path, record.master)) continue;
			if (out.some((c) => samePath(c.path, path))) continue;
			out.push({ path, label: scopeLabel(scopeKeyOf(p.scope)) });
		}
	}
	return out;
}

export function RemoteRemoveDialog({
	request,
	items,
	scopeLabel,
	placementPath,
	onClose,
	onChanged,
	onForgotten,
}: {
	request: RemoteRemoveRequest | null;
	/** The snapshot — link scopes, required-by and relink candidates. */
	items: readonly NgwaItem[];
	scopeLabel: (key: string) => string;
	placementPath: (p: NgwaItem['placements'][number]) => string;
	onClose: (result: RemoteDialogResult) => void;
	onChanged: () => void;
	/** Q6: the item now shows as `local`. */
	onForgotten: (record: NgwaRemoteRecord) => void;
}) {
	return (
		<Dialog
			open={request !== null}
			onOpenChange={(o) => {
				if (!o) onClose(null);
			}}
		>
			{request && (
				<RemoteRemoveBody
					key={`${request.record.kind}:${request.record.name}`}
					request={request}
					items={items}
					scopeLabel={scopeLabel}
					placementPath={placementPath}
					onClose={onClose}
					onChanged={onChanged}
					onForgotten={onForgotten}
				/>
			)}
		</Dialog>
	);
}

function RemoteRemoveBody({
	request,
	items,
	scopeLabel,
	placementPath,
	onClose,
	onChanged,
	onForgotten,
}: {
	request: RemoteRemoveRequest;
	items: readonly NgwaItem[];
	scopeLabel: (key: string) => string;
	placementPath: (p: NgwaItem['placements'][number]) => string;
	onClose: (result: RemoteDialogResult) => void;
	onChanged: () => void;
	onForgotten: (record: NgwaRemoteRecord) => void;
}) {
	const { item, record: R } = request;
	const label = item.display_name || item.name;
	const [links, setLinks] = useState<string[] | null>(null);
	const [checkError, setCheckError] = useState<string | null>(null);
	const [choice, setChoice] = useState<Choice>('unlink');
	const [ack, setAck] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const [note, setNote] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
	const [relinkRows, setRelinkRows] = useState<ObaRelinkRow[] | null>(null);

	const recheck = useCallback(async () => {
		setCheckError(null);
		try {
			setLinks(await obaDependents(R.kind, R.name));
		} catch (e) {
			setCheckError(errText(e));
		}
	}, [R.kind, R.name]);
	useEffect(() => {
		void recheck();
	}, [recheck]);

	// Required by: every scope's copy of the item, inverted from requires[].
	const requiredBy = useMemo(() => {
		const seen = new Map<string, { name: string; kind: string }>();
		for (const it of items) {
			if (it.name !== R.name) continue;
			for (const r of it.required_by)
				seen.set(`${r.kind}:${r.name}`, { name: r.name, kind: String(r.kind) });
		}
		return [...seen.values()];
	}, [items, R.name]);

	const candidates = useMemo(
		() => relinkCandidates(items, R, scopeLabel, placementPath),
		[items, R, scopeLabel, placementPath]
	);
	const [relinkTo, setRelinkTo] = useState<string | null>(null);
	const target = relinkTo ?? candidates[0]?.path ?? null;

	/** A link's scope, from the scan; the path itself is what is shown. */
	function linkScope(path: string): string {
		for (const it of items) {
			for (const p of it.placements) {
				if (samePath(p.path, path) || samePath(placementPath(p), path)) {
					const s = scopeLabel(scopeKeyOf(p.scope));
					return p.engine === 'claude' ? s : `${s} · ${p.engine}`;
				}
			}
		}
		return 'link';
	}

	async function unlinkOne(path: string) {
		setNote(null);
		try {
			await obaUnlinkOne(path);
			setLinks((ls) => (ls ?? []).filter((l) => l !== path));
			setNote({ tone: 'ok', text: `Removed it from ${path}` });
		} catch (e) {
			setNote({ tone: 'bad', text: `Not removed: ${errText(e)}` });
		} finally {
			onChanged();
		}
	}

	async function pickFolder() {
		try {
			const picked = await openDialog({
				directory: isDirKind(R.kind),
				multiple: false,
				title: `Choose another copy of ${R.name}`,
			});
			const path = Array.isArray(picked) ? picked[0] : picked;
			if (path) setRelinkTo(path);
		} catch (e) {
			setNote({ tone: 'bad', text: `Couldn’t open the folder picker: ${errText(e)}` });
		}
	}

	/** Delete the vault copy once its links are dealt with; branch on the verdict. */
	async function deleteMaster(done: string) {
		setBusy('Deleting it');
		const outcome = await obaSafeDelete(R.kind, R.name);
		if (outcome.verdict === 'deleted' || outcome.verdict === 'unlinked') {
			onClose({ ok: true, text: done });
			return;
		}
		if (outcome.verdict === 'refused_external') {
			setNote({
				tone: 'bad',
				text: 'Not deleted. Its files are outside the folder Ikenga looks after, so remove them where they are.',
			});
			return;
		}
		// refused_dependents: a link appeared mid-flow. Re-list, keep the choice.
		setLinks(outcome.dependents);
		setNote({
			tone: 'bad',
			text: `Not deleted. ${outcome.dependents.length === 1 ? 'Something else started' : `${outcome.dependents.length} other places started`} using it meanwhile. The list above is up to date; your choice is kept.`,
		});
	}

	async function confirm() {
		if (links === null) return;
		const n = links.length;
		setNote(null);
		setRelinkRows(null);
		try {
			if (choice === 'forget') {
				setBusy('Taking it off the list');
				await obaForget(R.kind, R.name);
				onForgotten(R);
				onClose({
					ok: true,
					text: `Took ${label} off the list. Its files are as they were.`,
				});
				return;
			}
			if (choice === 'relink') {
				if (!target) return;
				setBusy('Pointing them at the other copy');
				const rows = await obaRelinkDependents(links, target);
				const failed = rows.filter((r) => !r.ok);
				if (failed.length) {
					setRelinkRows(rows);
					setNote({
						tone: 'bad',
						text: `${failed.length} of ${rows.length} couldn’t be pointed at the other copy, so this one was kept.`,
					});
					await recheck();
					return;
				}
				await deleteMaster(`Deleted ${label}. ${n === 1 ? 'The place' : `The ${n} places`} that used it now use ${target}`);
				return;
			}
			for (const l of links) {
				setBusy('Removing it everywhere');
				await obaUnlinkOne(l);
			}
			await deleteMaster(
				`Deleted ${label}${n ? `, and removed it from ${n} ${n === 1 ? 'place' : 'places'}` : ''}`
			);
		} catch (e) {
			setNote({ tone: 'bad', text: errText(e) });
			await recheck();
		} finally {
			setBusy(null);
			onChanged();
		}
	}

	const n = links?.length ?? 0;
	const needAck = choice === 'unlink' && requiredBy.length > 0;
	const checking = links === null;
	const relinkOff = n === 0;
	const confirmLabel = checking
		? 'Remove'
		: choice === 'unlink'
			? n
				? `Remove from ${n} and delete`
				: 'Delete it'
			: choice === 'relink'
				? 'Switch and delete'
				: 'Take it off the list';
	const blocked =
		checking ||
		(needAck && !ack) ||
		(choice === 'relink' && (!target || relinkOff)) ||
		busy !== null;

	const opt = (
		k: Choice,
		c1: string,
		c2: React.ReactNode,
		extra?: React.ReactNode,
		off?: boolean
	) => (
		<label
			className={`choice${choice === k ? ' on' : ''}`}
			data-choice={k}
			aria-disabled={off || undefined}
		>
			<input
				type="radio"
				name="ngwa-remove"
				value={k}
				checked={choice === k}
				disabled={off || busy !== null}
				onChange={() => setChoice(k)}
			/>
			<span style={{ flex: 1, minWidth: 0 }}>
				<span className="c1">{c1}</span>
				<span className="c2">{c2}</span>
				{choice === k && extra}
			</span>
		</label>
	);

	return (
		<DialogContent
			data-ngwa-confirm
			data-ngwa-remote
			data-remote-remove
			className={cn(FRAME, 'wide')}
			showCloseButton={false}
		>
			<DialogHeader className="min-h-0 gap-3 overflow-y-auto px-5 pb-4 pt-5 text-left">
				<DialogTitle className="text-xl font-medium leading-tight [font-family:var(--font-display)]">
					Remove {label}?
				</DialogTitle>
				<DialogDescription asChild>
					<div className="ngwa-confirm-body">
						{checking ? (
							<div data-remove-checking>
								<p>
									<span className="emberbar">
										<i />
										Looking for everywhere {label} is used…
									</span>
								</p>
								{checkError && (
									<p className="bad" role="alert">
										Couldn’t find out where it is used, so it can’t be removed yet: <code>{checkError}</code>
									</p>
								)}
							</div>
						) : (
							<>
								<p>
									{n
										? `${n} ${n === 1 ? 'place uses' : 'places use'} this copy. Once it’s deleted, you can’t get it back.`
										: 'Nothing uses it. Once it’s deleted, you can’t get it back.'}
								</p>
								{n > 0 && (
									<div data-linked>
										<div className="subhead first">Used in {n}</div>
										{links.map((path) => (
											<div className="drow" key={path} data-link={path}>
												<span className="k2">{linkScope(path)}</span>
												<span className="val mono">{path}</span>
												<span className="rt">
													<PanelButton
														kind="quiet"
														data-unlink={path}
														disabled={busy !== null}
														onClick={() => void unlinkOne(path)}
													>
														Remove here only
													</PanelButton>
												</span>
											</div>
										))}
									</div>
								)}
								{requiredBy.length > 0 && (
									<div data-required-by>
										<div className="subhead">Needed by</div>
										<p>{requiredBy.map((r) => r.name).join(', ')}</p>
									</div>
								)}
								<p data-vault-copy>
									Its files: <code>{R.master ?? '—'}</code>
								</p>
								<div className="subhead">What should happen?</div>
								{opt(
									'unlink',
									n ? 'Remove it everywhere' : 'Delete it',
									<>
										Its files are deleted at once. To get it back you would install it again from{' '}
										<code>{R.url}</code>.
									</>
								)}
								{opt(
									'relink',
									'Switch them to another copy',
									relinkOff
										? 'Nothing uses it, so there is nothing to switch.'
										: candidates.length || relinkTo
											? `They keep working, with the other copy of ${R.name}. This one is deleted.`
											: `No other copy of ${R.name} was found. Choose a folder that has one.`,
									<>
										{target && (
											<span className="relinkto" data-relink-target>
												<ArrowRight className="h-3 w-3" />
												{target}
												<span className="note" style={{ marginLeft: 'auto' }}>
													{candidates.find((c) => c.path === target)?.label ?? 'chosen'}
												</span>
											</span>
										)}
										{candidates.length > 1 &&
											candidates
												.filter((c) => c.path !== target)
												.map((c) => (
													<button
														key={c.path}
														type="button"
														className="chip"
														onClick={() => setRelinkTo(c.path)}
													>
														{c.label}: {c.path}
													</button>
												))}
										<button
											type="button"
											className="chip"
											data-pickcopy
											disabled={busy !== null}
											onClick={() => void pickFolder()}
										>
											Choose another folder…
										</button>
									</>,
									relinkOff
								)}
								{opt(
									'forget',
									'Take it off the list, keep the files',
									'Everything keeps working as it does now. Ikenga stops updating it.'
								)}
								{needAck && (
									<label className="ackrow">
										<input
											type="checkbox"
											data-ack
											checked={ack}
											onChange={(e) => setAck(e.target.checked)}
										/>
										<span>
											<b>{requiredBy.map((r) => r.name).join(', ')}</b> needs this and may stop
											working. Remove it anyway.
										</span>
									</label>
								)}
								{relinkRows && (
									<div data-relink-failures>
										{relinkRows
											.filter((r) => !r.ok)
											.map((r) => (
												<div className="drow" key={r.link}>
													<span className="val mono">{r.link}</span>
													<span className="rt bad">{r.error}</span>
												</div>
											))}
									</div>
								)}
							</>
						)}
						{busy && (
							<p>
								<span className="emberbar" role="status">
									<i />
									{busy}
								</span>
							</p>
						)}
						{note && (
							<p
								className={note.tone === 'bad' ? 'bad' : 'yes'}
								role={note.tone === 'bad' ? 'alert' : 'status'}
								data-remove-note
							>
								{note.text}
							</p>
						)}
					</div>
				</DialogDescription>
			</DialogHeader>
			<DialogFooter className="flex-row justify-end gap-2 border-t border-border-soft px-5 py-3">
				<PanelButton kind="outline" disabled={busy !== null} onClick={() => onClose(null)}>
					Cancel
				</PanelButton>
				<PanelButton
					kind={choice === 'forget' ? 'primary' : 'danger'}
					data-remove-confirm=""
					disabled={blocked}
					title={needAck && !ack ? 'Tick the box above first' : undefined}
					aria-busy={busy !== null || undefined}
					onClick={() => void confirm()}
				>
					{confirmLabel}
				</PanelButton>
			</DialogFooter>
		</DialogContent>
	);
}
