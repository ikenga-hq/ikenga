// Keys: what every key does. Conflicts come first, each saying which action
// wins and where; pressing a key in the search box finds what uses it. Keys
// are changed through the shared recorder. OS-wide keys change only for every
// project (DEC-60); a project's keys are held until you trust them (DEC-65);
// a new chord warns about the delay it adds (DEC-57). `data-state` is
// `conflict` while two actions want one key on the platform shown.

import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, FileText, RotateCcw, Search, Shield, X } from 'lucide-react';
import { useSearch } from '@tanstack/react-router';
import { Button } from '@/components/ui/button';
import { commandHidden, useConversationsEnabled } from '@/shell/conversations/store';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import {
	ActionsFileNotWritableError,
	ActionsValidationError,
	addKeybinding,
	type EffectiveKeymapEntry,
	keyHolder,
	LowerScopeOverrideError,
	rebindKey,
	resetKeybindings,
	resetKeyOverride,
	unbindKey,
} from '@/lib/actions/store';
import { chordsByPrefix, chordPrefixDelays } from '@/lib/keymap/chord';
import { getOsShortcutStatuses, subscribeOsShortcutStatuses } from '@/lib/keymap/dispatcher';
import { formatKeyLabel, isMacPlatform, resolveCombo, splitKeySequence, strokesFromEvent, validateKeySequence } from '@/lib/keymap/platform';
import type { KeymapPlatform } from '@/lib/keymap/registry';
import { NgwaTrustSheet } from '@/shell/ngwa/ngwa-trust-sheet';
import { KeyRecorder, toCanonical } from '../shared/key-recorder';
import { Kbd } from '../shared/kbd';
import type { ActionsSurfaceProps } from '../types';
import {
	buildKeyRows,
	conflictsForRow,
	isScopeOverride,
	type KeyRow,
	matchesKey,
	matchesQuery,
	otherEntry,
	whenLabel,
	conflictViews,
	type KeyFilter,
} from './rows';
import './keys.css';

function actionsErrorMessage(err: unknown): string {
	if (
		err instanceof ActionsFileNotWritableError ||
		err instanceof ActionsValidationError ||
		err instanceof LowerScopeOverrideError ||
		err instanceof Error
	) {
		return err.message;
	}
	return String(err);
}

/** `KeymapEntry.source` spells the default layer `'default'`; the Actions
 *  tab's `.kind k-*` badges (reused here) spell it `'builtin'` — the same
 *  mapping `EffectiveAction.source` already uses for that layer. */
function sourceClass(source: string): string {
	return source === 'default' ? 'builtin' : source;
}

function sourceLabel(source: string): string {
	return { default: 'Built in', package: 'A package', personal: 'You', project: 'Project' }[source] ?? source;
}

function fileBaseName(root: string | null): string {
	return root?.replace(/[/\\]+$/, '').split(/[\\/]/).pop() ?? 'project';
}

function keybindingsPathLabel(scope: 'personal' | 'project', projectRoot: string | null): string {
	return scope === 'personal' ? '~/.ikenga/keybindings.json' : `${fileBaseName(projectRoot)}/.ikenga/keybindings.json`;
}

/** Live registration status for an OS-wide row (WP-54's `startOsShortcutSync`
 *  accessor, `keymap/dispatcher.ts`) — re-read on every publish. */
function useOsShortcutStatuses() {
	const [statuses, setStatuses] = useState(() => getOsShortcutStatuses());
	useEffect(() => subscribeOsShortcutStatuses(() => setStatuses(getOsShortcutStatuses())), []);
	return statuses;
}

const LEFT_KEY = 'ikenga.keys.left-conflicts';

/** Conflicts someone chose to leave. A convenience of this window only. */
function readLeft(): string[] {
	try {
		const raw: unknown = JSON.parse(localStorage.getItem(LEFT_KEY) ?? '[]');
		return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
	} catch {
		return [];
	}
}

/** The key someone pressed in the search box to look it up, or `null` when
 *  they are typing a name (or editing one). */
export function lookedUpKey(
	e: Pick<
		KeyboardEvent<HTMLInputElement>,
		'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'nativeEvent'
	>,
	hasText: boolean,
	mac: boolean
): string | null {
	const named = /^F([1-9]|1\d|2[0-4])$/.test(e.key);
	// AltGr types characters: it is Ctrl+Alt on Windows, and Option on a Mac.
	const typesText = e.altKey && !e.metaKey && e.key.length === 1 && (mac || e.ctrlKey);
	if (typesText || !(e.ctrlKey || e.metaKey || e.altKey || named)) return null;
	const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
	// With words in the box, these edit them.
	if (hasText && primary && !e.altKey && /^[acvxyz]$/i.test(e.key)) return null;
	if (/^(Arrow|Home|End|Backspace|Delete|Tab)/.test(e.key) && hasText) return null;
	const [stroke] = strokesFromEvent(e.nativeEvent);
	if (!stroke) return null;
	const key = toCanonical(stroke, mac);
	return validateKeySequence(key) === null ? key : null;
}

export function KeysSurface({ scope, model, onScopeChange }: ActionsSurfaceProps) {
	const search = useSearch({ strict: false }) as { action?: string } | undefined;
	const [previewPlatform, setPreviewPlatform] = useState<KeymapPlatform>(() => (isMacPlatform() ? 'mac' : 'other'));
	const [textQuery, setTextQuery] = useState('');
	const [keyQuery, setKeyQuery] = useState<string | null>(null);
	const [editingRowId, setEditingRowId] = useState<string | null>(null);
	const [restrictingRowId, setRestrictingRowId] = useState<string | null>(null);
	const [restrictValue, setRestrictValue] = useState('');
	const [rowError, setRowError] = useState<{ rowId: string; message: string } | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [trustOpen, setTrustOpen] = useState(false);
	const [confirmingResetAll, setConfirmingResetAll] = useState(false);
	const [filter, setFilter] = useState<KeyFilter>('all');
	const [left, setLeft] = useState(readLeft);

	const mac = previewPlatform === 'mac';
	const osStatuses = useOsShortcutStatuses();

	const conversations = useConversationsEnabled();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `commandHidden` reads `conversations`.
	const rows = useMemo(
		() => buildKeyRows(model, previewPlatform, scope).filter((r) => !commandHidden(r.command)),
		[model, previewPlatform, scope, conversations]
	);
	const conflicts = model.keymap.conflicts[previewPlatform];

	// DEC-57: the rows the palette-delay warning marks — a single-stroke
	// binding that some bound chord makes a chord prefix (`chordPrefixDelays`,
	// `keymap/chord.ts` — built for exactly this row, WP-49 hand-off).
	const chordDelayCommands = useMemo(() => {
		const bound = rows.filter((r): r is KeyRow & { entry: EffectiveKeymapEntry } => r.kind === 'bound' && !!r.entry);
		return new Set(chordPrefixDelays(bound.map((r) => r.entry), mac).map((d) => d.binding.command));
	}, [rows, mac]);

	// Deep link from the Actions detail pane's Rebind… button (`?action=<id>`).
	// Applied once per id: `rows` gets a new reference on every model publish
	// (including the one this same edit triggers on save), so gating only on
	// `search.action` unchanged would reopen the recorder right after a
	// successful commit. The ref remembers which id this surface already
	// acted on; it's set only once the row actually exists to act on.
	const consumedDeepLinkRef = useRef<string | null>(null);
	useEffect(() => {
		if (!search?.action || consumedDeepLinkRef.current === search.action) return;
		const target = rows.find((r) => r.command === search.action && r.kind !== 'held');
		if (!target) return;
		consumedDeepLinkRef.current = search.action;
		setEditingRowId(target.rowId);
	}, [search?.action, rows]);

	const filtered = useMemo(() => {
		const kept = rows.filter((r) =>
			filter === 'changed'
				? isScopeOverride(r, scope) || r.kind === 'unbound'
				: filter === 'conflicts'
					? conflictsForRow(r, conflicts).clashes.length > 0
					: true
		);
		if (keyQuery !== null) return kept.filter((r) => matchesKey(r, keyQuery, previewPlatform));
		return kept.filter((r) => matchesQuery(r, textQuery));
	}, [rows, textQuery, keyQuery, previewPlatform, filter, scope, conflicts]);

	const clashes = useMemo(
		() => conflictViews(model, previewPlatform, fileBaseName(model.projectRoot)),
		[model, previewPlatform]
	);

	function leave(id: string) {
		const next = [...left.filter((x) => x !== id), id].slice(-50);
		setLeft(next);
		try {
			localStorage.setItem(LEFT_KEY, JSON.stringify(next));
		} catch {
			// Kept for as long as the page is open.
		}
	}

	/** Starts the recorder on an action's row, in the file its key is in. */
	function changeKey(entry: EffectiveKeymapEntry) {
		const row = rows.find((r) => r.entry === entry);
		if (!row) return;
		const owner = entry.origin?.scope;
		if (owner && owner !== scope) onScopeChange?.(owner);
		setFilter('all');
		setTextQuery('');
		setKeyQuery(null);
		clearRowError(row.rowId);
		setEditingRowId(row.rowId);
	}

	const boundCount = rows.filter((r) => r.kind === 'bound').length;
	// D-06's own "N changed" footer count (`actions.html:~3454`) — only this
	// scope's own overrides, the same gate `isScopeOverride` uses for the
	// row's "changed" chip and its Reset button (WP-60 review, HIGH).
	const changedCount = rows.filter((r) => isScopeOverride(r, scope)).length;
	// `conflicts()` already yields each clashing pair once (`i < j` over the
	// same-key group), so its length is the pair count directly.
	const clashCount = conflicts.clashes.length;
	const openClashes = clashes.filter((c) => !left.includes(c.id));
	const hasClash = clashCount > 0;

	function clearRowError(rowId: string) {
		setRowError((e) => (e?.rowId === rowId ? null : e));
	}

	function osStatusFor(row: KeyRow): { registered: boolean; reason: string | null } | undefined {
		if (!row.osWide || !row.key) return undefined;
		return osStatuses.find((s) => s.command === row.command && s.key === row.key);
	}

	// DEC-57: the palette-delay warning — only once the write it warns about
	// has actually landed (WP-60 review, conformance: a warning for a write
	// that then throws would be a lie), so every call site awaits its store
	// call first and only then asks this whether to warn.
	function chordDelayWarning(row: KeyRow, combo: string, excludeEntry: EffectiveKeymapEntry | undefined): string | null {
		if (validateKeySequence(combo) !== null) return null;
		const strokes = splitKeySequence(combo);
		if (strokes.length !== 2) return null;
		const firstResolved = resolveCombo(strokes[0], mac);
		const others = rows
			.filter((r): r is KeyRow & { entry: EffectiveKeymapEntry } => r.kind === 'bound' && !!r.entry && r.entry !== excludeEntry)
			.map((r) => r.entry);
		const already = (chordsByPrefix(others, mac).get(firstResolved)?.length ?? 0) > 0;
		if (already) return null;
		return `${row.label} now needs two keys in a row. ${formatKeyLabel(firstResolved, { mac })} now waits up to 900 ms for a second key, so everything else on that key is slower, Search included.`;
	}

	async function commitRecord(row: KeyRow, combo: string) {
		setRowError(null);
		try {
			if (row.kind === 'requested') {
				if (combo) {
					// §7.3's derived `when` — kept on the bind request path too
					// (WP-60 review, MEDIUM), same as the request already carries.
					const when = row.request?.when;
					await addKeybinding(scope, { key: combo, command: row.command, ...(when && when !== 'always' ? { when } : {}) });
					const warning = chordDelayWarning(row, combo, undefined);
					if (warning) setNotice(warning);
				}
				setEditingRowId(null);
				return;
			}
			const entry = row.entry;
			if (!entry) return;
			if (!combo) {
				await unbindKey(scope, entry);
				setEditingRowId(null);
				return;
			}
			await rebindKey(scope, entry, combo);
			const warning = chordDelayWarning(row, combo, entry);
			if (warning) setNotice(warning);
			setEditingRowId(null);
		} catch (err) {
			setRowError({ rowId: row.rowId, message: actionsErrorMessage(err) });
		}
	}

	async function handleReset(row: KeyRow) {
		setRowError(null);
		try {
			await resetKeyOverride(scope, row.command);
		} catch (err) {
			setRowError({ rowId: row.rowId, message: actionsErrorMessage(err) });
		}
	}

	async function handleUnbindOther(row: KeyRow, other: EffectiveKeymapEntry) {
		setRowError(null);
		try {
			await unbindKey(scope, other);
		} catch (err) {
			setRowError({ rowId: row.rowId, message: actionsErrorMessage(err) });
		}
	}

	async function submitRestrict(row: KeyRow) {
		const entry = row.entry;
		if (!entry || !restrictValue.trim()) return;
		setRowError(null);
		try {
			await rebindKey(scope, entry, entry.key, { when: restrictValue.trim() });
			setRestrictingRowId(null);
			setRestrictValue('');
		} catch (err) {
			setRowError({ rowId: row.rowId, message: actionsErrorMessage(err) });
		}
	}

	async function handleResetAll() {
		const file = keybindingsPathLabel(scope, model.projectRoot);
		const ok = await confirmDialog(`Every key you changed goes back to how it started. This rewrites ${file}.`, {
			title: 'Reset all keys?',
			kind: 'warning',
			okLabel: 'Reset all',
		});
		if (!ok) return;
		setConfirmingResetAll(true);
		try {
			await resetKeybindings(scope);
		} catch (err) {
			setRowError({ rowId: '__all__', message: actionsErrorMessage(err) });
		} finally {
			setConfirmingResetAll(false);
		}
	}

	function handleKeySearchRecord(combo: string) {
		if (!combo) {
			setKeyQuery(null);
			return;
		}
		setKeyQuery(combo);
		setTextQuery('');
		const holder = keyHolder(combo, previewPlatform);
		const label = formatKeyLabel(combo, { mac });
		setNotice(holder ? null : `Nothing uses ${label}.`);
	}

	useEffect(() => {
		if (!notice) return;
		const t = setTimeout(() => setNotice(null), 5000);
		return () => clearTimeout(t);
	}, [notice]);

	// D-06's Edit auto-starts the recorder (WP-60 review, conformance):
	// there is no imperative handle on the shared `KeyRecorder` to start it
	// with, so — the same trick the design's own vanilla-JS renderer uses
	// (`makeRecorder(rec, …); setTimeout(() => rec.click(), 0)`) — this finds
	// the one recorder button that just mounted for the row now editing and
	// clicks it once, in effect (never touches `shared/key-recorder.tsx`).
	const tableRef = useRef<HTMLTableElement>(null);
	useEffect(() => {
		if (!editingRowId) return;
		const btn = tableRef.current?.querySelector<HTMLButtonElement>('[data-active-recorder] button.rec');
		btn?.click();
	}, [editingRowId]);

	const dataState = hasClash ? 'conflict' : 'keys';

	return (
		<div data-state={dataState} className="keyswrap flex-1 min-h-0 flex flex-col">
			<div className="keyhead">
				<div className="search keysearch">
					<Search aria-hidden className="h-3.5 w-3.5" />
					{keyQuery !== null && <Kbd combo={keyQuery} mac={mac} />}
					<input
						type="text"
						placeholder={keyQuery === null ? 'Type a name, or press a key' : ''}
						aria-label="Find by name or key"
						aria-describedby="keysearch-found"
						value={textQuery}
						onKeyDown={(e) => {
							if (e.key === 'Escape' && (textQuery || keyQuery !== null)) {
								e.preventDefault();
								e.stopPropagation();
								setTextQuery('');
								setKeyQuery(null);
								return;
							}
							if (e.key === 'Backspace' && keyQuery !== null && !textQuery) {
								e.preventDefault();
								setKeyQuery(null);
								return;
							}
							const pressed = lookedUpKey(e, textQuery.length > 0, isMacPlatform());
							if (!pressed) return;
							// Look it up; don't run it.
							e.preventDefault();
							e.stopPropagation();
							handleKeySearchRecord(pressed);
						}}
						onChange={(e) => {
							setTextQuery(e.target.value);
							setKeyQuery(null);
						}}
					/>
					{(textQuery || keyQuery !== null) && (
						<button
							type="button"
							aria-label="Clear search"
							onClick={() => {
								setTextQuery('');
								setKeyQuery(null);
							}}
						>
							<X className="h-3 w-3" />
						</button>
					)}
				</div>
				<span id="keysearch-found" role="status" className="sr-only">
					{keyQuery !== null
						? `${filtered.length} for ${formatKeyLabel(keyQuery, { mac })}`
						: textQuery
							? `${filtered.length} found`
							: ''}
				</span>
				<span className="platseg" role="group" aria-label="Which keys">
					{(
						[
							['all', 'All'],
							['changed', `Changed by you ${changedCount}`],
							['conflicts', `Conflicts ${clashCount}`],
						] as const
					).map(([id, label]) => (
						<button
							key={id}
							type="button"
							aria-pressed={filter === id}
							className={filter === id ? 'on' : ''}
							onClick={() => setFilter(id)}
						>
							{label}
						</button>
					))}
				</span>
				<span className="platseg" role="group" aria-label="Keys as they are on">
					<button type="button" aria-pressed={mac} className={mac ? 'on' : ''} onClick={() => setPreviewPlatform('mac')}>
						macOS
					</button>
					<button type="button" aria-pressed={!mac} className={mac ? '' : 'on'} onClick={() => setPreviewPlatform('other')}>
						Windows / Linux
					</button>
				</span>
				<span className="rt" style={{ marginLeft: 'auto', display: 'flex', gap: 'var(--space-2)' }}>
					<Button variant="outline" size="sm" disabled={confirmingResetAll} onClick={() => void handleResetAll()}>
						<RotateCcw className="mr-1.5 h-3 w-3" />
						Reset all
					</Button>
				</span>
			</div>

			{!mac && (
				<div className="keynotice" role="note">
					<span>
						In a terminal, Ctrl with a letter goes to the terminal. A key you set yourself works there too.
					</span>
				</div>
			)}
			{notice && (
				<div className="keynotice" role="status">
					<AlertTriangle className="h-3 w-3" />
					<span>{notice}</span>
				</div>
			)}
			{rowError?.rowId === '__all__' && (
				<div className="keynotice danger" role="alert">
					{rowError.message}
				</div>
			)}

			<div className="sc" style={{ flex: 1, minHeight: 0 }}>
				{openClashes.length > 0 && filter !== 'changed' && !textQuery && keyQuery === null && (
					<ul className="clashlist" aria-label="Conflicts">
						{openClashes.map((c) => (
							<li key={c.id} className="clashcard" data-conflict={c.id}>
								<p className="clashtitle">
									Two actions use <Kbd combo={c.key} mac={mac} />
								</p>
								<p className="clashsays">{c.says}</p>
								<div className="clashacts">
									<button type="button" className="chip" onClick={() => changeKey(c.winner)}>
										Change the key for “{c.winnerName}”
									</button>
									<button type="button" className="chip" onClick={() => changeKey(c.loser)}>
										Change the key for “{c.loserName}”
									</button>
									<button type="button" className="chip" onClick={() => leave(c.id)}>
										Leave it
									</button>
								</div>
							</li>
						))}
					</ul>
				)}
				<table className="keys" ref={tableRef}>
					<thead>
						<tr>
							<th>Action</th>
							<th className="c-key">Key</th>
							<th className="c-when">Where it works</th>
							<th className="c-src">Set by</th>
							<th className="c-act">
								<span className="sr-only">Change</span>
							</th>
						</tr>
					</thead>
					<tbody>
						{filtered.length === 0 && (
							<tr>
								<td colSpan={5}>
									<div className="empty">
										{keyQuery !== null
											? `Nothing uses ${formatKeyLabel(keyQuery, { mac })}.`
											: textQuery
												? 'No key or action by that name.'
												: filter === 'changed'
													? 'You haven’t changed any keys here.'
													: 'No conflicts.'}
									</div>
								</td>
							</tr>
						)}
						{filtered.map((row) => {
							const rc = conflictsForRow(row, conflicts);
							const hard = rc.clashes.length > 0;
							const editing = editingRowId === row.rowId;
							const restricting = restrictingRowId === row.rowId;
							const status = osStatusFor(row);
							const canEditOsWide = !row.osWide || scope === 'personal';
							const err = rowError?.rowId === row.rowId ? rowError.message : null;
							return (
								<KeyTableRow
									key={row.rowId}
									row={row}
									mac={mac}
									hard={hard}
									isOverride={isScopeOverride(row, scope)}
									clashes={rc.clashes}
									precedence={rc.precedence}
									editing={editing}
									restricting={restricting}
									restrictValue={restrictValue}
									setRestrictValue={setRestrictValue}
									chordDelay={row.kind === 'bound' && chordDelayCommands.has(row.command) && !!row.key}
									osStatus={status}
									canEdit={canEditOsWide}
									error={err}
									onStartEdit={() => {
										setEditingRowId(row.rowId);
										clearRowError(row.rowId);
									}}
									onCancelEdit={() => setEditingRowId(null)}
									onRecord={(combo) => void commitRecord(row, combo)}
									onReset={() => void handleReset(row)}
									onUnbindOther={(other) => void handleUnbindOther(row, other)}
									onStartRestrict={() => {
										setRestrictingRowId(row.rowId);
										setRestrictValue(row.entry?.when ?? '');
									}}
									onCancelRestrict={() => setRestrictingRowId(null)}
									onSubmitRestrict={() => void submitRestrict(row)}
									onTrust={() => setTrustOpen(true)}
								/>
							);
						})}
					</tbody>
				</table>
			</div>

			<div className="mfoot">
				<FileText className="h-3.5 w-3.5" />
				<span>
					{boundCount} keys. Yours are kept in{' '}
					<span className="mono">{keybindingsPathLabel(scope, model.projectRoot)}</span>. Two keys in a row, such as{' '}
					<span className="mono">{formatKeyLabel('mod+k mod+r', { mac })}</span>, work too.
				</span>
			</div>

			<NgwaTrustSheet
				open={trustOpen}
				onOpenChange={setTrustOpen}
				item={null}
				mode="project-actions"
				projectActions={{ projectId: model.projectId, projectName: fileBaseName(model.projectRoot) }}
			/>
		</div>
	);
}

interface KeyTableRowProps {
	row: KeyRow;
	mac: boolean;
	hard: boolean;
	isOverride: boolean;
	clashes: ReturnType<typeof conflictsForRow>['clashes'];
	precedence: ReturnType<typeof conflictsForRow>['precedence'];
	editing: boolean;
	restricting: boolean;
	restrictValue: string;
	setRestrictValue: (v: string) => void;
	chordDelay: boolean;
	osStatus: { registered: boolean; reason: string | null } | undefined;
	canEdit: boolean;
	error: string | null;
	onStartEdit: () => void;
	onCancelEdit: () => void;
	onRecord: (combo: string) => void;
	onReset: () => void;
	onUnbindOther: (other: EffectiveKeymapEntry) => void;
	onStartRestrict: () => void;
	onCancelRestrict: () => void;
	onSubmitRestrict: () => void;
	onTrust: () => void;
}

function KeyTableRow({
	row,
	mac,
	hard,
	isOverride,
	clashes,
	precedence,
	editing,
	restricting,
	restrictValue,
	setRestrictValue,
	chordDelay,
	osStatus,
	canEdit,
	error,
	onStartEdit,
	onCancelEdit,
	onRecord,
	onReset,
	onUnbindOther,
	onStartRestrict,
	onCancelRestrict,
	onSubmitRestrict,
	onTrust,
}: KeyTableRowProps) {
	const rowClass = editing ? 'editing' : hard ? 'clash' : row.kind === 'held' ? 'held' : '';
	// Bound once so every reference below (including inside the `onClick`
	// closures) narrows to `EffectiveKeymapEntry`, not `EffectiveKeymapEntry |
	// undefined` — TS does not keep `row.entry`'s narrowing across a closure.
	const clashEntry: EffectiveKeymapEntry | undefined = row.entry;
	return (
		<>
			<tr className={rowClass || undefined}>
				<td>
					<span className="cmdlbl">{row.label}</span>
					{row.kind === 'requested' && <span className="pchip">asked for a key</span>}
					{row.kind === 'held' && <span className="pchip danger">waits for you to trust it</span>}
					{row.kind === 'unbound' && <span className="pchip">turned off</span>}
					{isOverride && <span className="newchip">changed</span>}
				</td>
				<td className="c-key" data-active-recorder={editing || undefined}>
					{row.kind === 'requested' ? (
						editing ? (
							<KeyRecorder size="sm" onRecord={onRecord} onCancel={onCancelEdit} />
						) : (
							<span className="reqkey">
								<Kbd combo={null} mac={mac} empty="None" />
								{row.heldBy && (
									<span className="heldby">
										its key is used by <b>{row.heldBy.kind === 'native-role' ? row.heldBy.key : row.heldBy.command}</b>
									</span>
								)}
							</span>
						)
					) : row.kind === 'unbound' ? (
						<span className="reqkey">
							<Kbd combo={null} mac={mac} empty="None" />
							<span className="heldby">
								was <Kbd combo={row.key} mac={mac} />
							</span>
						</span>
					) : editing ? (
						<KeyRecorder size="sm" value={row.key} onRecord={onRecord} onCancel={onCancelEdit} />
					) : (
						<span className="reqkey">
							<Kbd combo={row.key} mac={mac} />
							{chordDelay && (
								<AlertTriangle
									className="h-3 w-3 chordwarn"
									aria-label="Waits up to 900 ms, because another action starts with this key"
								/>
							)}
						</span>
					)}
				</td>
				<td className="c-when mono">{whenLabel(row.when)}</td>
				<td className="c-src">
					<span className="srccell">
						<span className={`kind k-${sourceClass(row.source)}`}>
							<span className="src-dot" aria-hidden="true" />
							{sourceLabel(row.source)}
						</span>
						{row.osWide && <span className="pchip">In every app</span>}
						{osStatus && !osStatus.registered && (
							<span className="pchip danger">doesn’t work{osStatus.reason ? `: ${osStatus.reason}` : ''}</span>
						)}
					</span>
				</td>
				<td className="c-act">
					{row.kind === 'held' ? (
						<button type="button" className="chip" onClick={onTrust}>
							<Shield className="h-3 w-3" /> Trust…
						</button>
					) : row.kind === 'requested' ? (
						!editing && (
							<button type="button" className="chip" onClick={onStartEdit}>
								Set a key…
							</button>
						)
					) : row.kind === 'unbound' ? (
						<button type="button" className="chip" onClick={onReset}>
							Reset
						</button>
					) : (
						<>
							<button type="button" className="chip" disabled={!canEdit} onClick={editing ? onCancelEdit : onStartEdit}>
								{editing ? 'Cancel' : 'Change'}
								<span className="sr-only"> the key for {row.label}</span>
							</button>
							{isOverride && (
								<button type="button" className="chip" onClick={onReset}>
									Reset
								</button>
							)}
						</>
					)}
				</td>
			</tr>
			{error && (
				<tr className={rowClass || undefined}>
					<td colSpan={5}>
						<p className="rowerr" role="alert">
							{error}
						</p>
					</td>
				</tr>
			)}
			{!canEdit && row.osWide && (
				<tr>
					<td colSpan={5}>
						<p className="rowerr">A key that works in every app is changed for every project, not just this one.</p>
					</td>
				</tr>
			)}
			{hard && clashEntry && (
				<tr className="clash">
					<td colSpan={5}>
						<div className="clashnote">
							<AlertTriangle className="h-3.5 w-3.5" />
							<span>
								Also used by <b>{otherEntry(clashes[0], clashEntry).command}</b> ({whenLabel(otherEntry(clashes[0], clashEntry).when)})
								{precedence.length > 0 && (
									<>
										{' '}
										· also <b>{otherEntry(precedence[0], clashEntry).command}</b> ({whenLabel(otherEntry(precedence[0], clashEntry).when)}) elsewhere, which is fine
									</>
								)}
							</span>
							<span className="rt">
								<button
									type="button"
									className="chip"
									disabled={!canEdit}
									onClick={() => onUnbindOther(otherEntry(clashes[0], clashEntry))}
								>
									Turn off the other
								</button>
								{restricting ? (
									<>
										<input
											type="text"
											className="restrictinput mono"
											value={restrictValue}
											onChange={(e) => setRestrictValue(e.target.value)}
											placeholder="filesFocus"
											aria-label="Where this key works"
											disabled={!canEdit}
										/>
										<button type="button" className="chip" disabled={!canEdit} onClick={onSubmitRestrict}>
											Save
										</button>
										<button type="button" className="chip" disabled={!canEdit} onClick={onCancelRestrict}>
											Cancel
										</button>
									</>
								) : (
									// E_OS_WHEN (§6): an OS row's `when` is ignored — always
									// `always` — so "restrict to a narrower when" can never
									// apply to it (WP-60 review, conformance).
									!row.osWide && (
										<button type="button" className="chip" disabled={!canEdit} onClick={onStartRestrict}>
											Limit where…
										</button>
									)
								)}
								<button type="button" className="chip" disabled={!canEdit} onClick={onStartEdit}>
									Choose another key
								</button>
							</span>
						</div>
					</td>
				</tr>
			)}
		</>
	);
}
