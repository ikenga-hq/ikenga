// R57 · D-02 addendum — git / npx primitives in the Store.
//
// Three pieces the Store surface composes (frame-workbench-v4.html, blocks
// marked R57):
//   - `CatalogStoreRow`  a signed-catalog entry as an ordinary `.srow`;
//   - `CatalogSheet`     its install sheet: overview → requires closure →
//                        permissions / Share kola → trust → Install ▾ (P12);
//   - `AddUrlSheet`      Add from URL…: empty → resolving → resolved →
//                        installing → done | error, in the same sheet column,
//                        so the Store keeps a single consent surface.
// Every install is pinned to what the sheet showed (the catalog's pin, or the
// resolve result's SHA + hash). A pin mismatch is refused by the backend with
// nothing written, and gets its own state here.

import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/components/ui/utils';
import type { NgwaCatalogRow } from '@/lib/ngwa/enrichment';
import { kindWord } from '@/lib/ngwa/location';
import { webAccessNote } from '@/lib/ngwa/permission-words';
import type {
	PrimitiveInstallOutcome,
	PrimitiveInstallStage,
	StoreInstallScope,
} from '@/lib/ngwa/use-store-install';
import {
	type ConsentDep,
	catalogPin,
	type PrimitiveCatalogEntry,
	resolveCatalogClosure,
	shortSha,
} from '@/lib/registry/primitives';
import {
	type ClaudeStoreKind,
	type ClaudeStoreScope,
	isObaPinMismatch,
	type ResolvedSource,
} from '@/lib/tauri-cmd';
import { NOT_AVAILABLE_ON_SERVER_YET } from '@/lib/transport/unavailable';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { type InstallConsent, InstallSheet } from './install-sheet';
import { DISPLAY, Fact, Note, SideHeading } from './ngwa-page';

function errText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);

// ─── Panel pieces ────────────────────────────────────────────────────────────

export function PanelHead({
	title,
	about,
	onClose,
}: {
	title: string;
	about: string;
	onClose: () => void;
}) {
	return (
		<div className="flex items-start justify-between gap-2">
			<div className="flex min-w-0 flex-col gap-1">
				<h2 className={cn('text-xl font-medium leading-tight [overflow-wrap:anywhere]', DISPLAY)}>
					{title}
				</h2>
				<p className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{about}</p>
			</div>
			<button
				type="button"
				aria-label="Close"
				onClick={onClose}
				className="-mr-1.5 flex h-7 w-7 flex-none items-center justify-center rounded-[var(--radius-sm)] text-muted-foreground outline-none hover:bg-[var(--bg-raised)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
			>
				<X aria-hidden className="h-4 w-4" />
			</button>
		</div>
	);
}

/** What vouches for a git or npx copy: its line in the list, and the exact
 *  version when the list names one. The files themselves carry no signature. */
export function ObaTrust({ entry }: { entry: PrimitiveCatalogEntry }) {
	const pin = catalogPin(entry);
	const exact = pin?.sha ? shortSha(pin.sha) : pin?.hash ? `${pin.hash.slice(0, 19)}…` : null;
	return (
		<div data-oba-trust>
			<p className="text-[13px] text-muted-foreground" data-pinned-version>
				Ikenga signed the list that names it. The files come from {entry.source} and nobody signed
				them.{' '}
				{exact ? (
					<>
						The list names one exact version, <code className="font-mono text-xs">{exact}</code>. If
						the files don’t match it, nothing is installed.
					</>
				) : (
					'The list doesn’t name an exact version, so you get whatever is there today.'
				)}
			</p>
			<Fact name="From">
				<code className="font-mono text-xs">{entry.url}</code>
			</Fact>
		</div>
	);
}

// ─── What comes along (shared by the package, catalog and URL panels) ────────

/** Where a dep is fetched from. */
export function depProvenance(d: ConsentDep): string {
	if (d.resolution === 'catalog') return d.provenance;
	if (d.resolution === 'pinned') return d.provenance.replace(/ · not in catalog$/, '');
	return 'nowhere it names';
}

/** Deps named on their own line: fetched, and not in the signed list. */
export function extraConsentDeps(deps: readonly ConsentDep[]): ConsentDep[] {
	return deps.filter((d) => !d.satisfied && d.needsExtraConfirm);
}

export function extraConsents(deps: readonly ConsentDep[], name: string): InstallConsent[] {
	return extraConsentDeps(deps).map((d) => ({
		id: `dep:${d.name}`,
		says: `Bring along ${d.name}`,
		exact: [depProvenance(d)],
		detail: `It isn’t in the Store’s list. ${name} says where to get it, and nobody has checked it.`,
	}));
}

/** A hook or a tool runs without being asked each time. */
function runsByItself(kind: string): InstallConsent[] {
	if (kind !== 'hook' && kind !== 'mcp') return [];
	return [
		{
			id: 'runs',
			says: 'Run on this computer by itself',
			detail: `It is added to your settings file and ${
				kind === 'mcp' ? 'starts' : 'runs'
			} in every session where it works, with everything your account can do.`,
		},
	];
}

function depState(d: ConsentDep): string {
	if (d.satisfied) return 'already installed';
	if (d.resolution === 'catalog') return 'in the Store';
	return d.resolution === 'pinned' ? 'not in the Store' : 'can’t be found';
}

export function BringsAlong({ deps, name }: { deps: readonly ConsentDep[]; name: string }) {
	if (deps.length === 0) return null;
	return (
		<div data-requires className="pt-5">
			<SideHeading>It brings along</SideHeading>
			<ul aria-label={`Comes with ${name}`}>
				{deps.map((d) => (
					<li
						key={`${d.kind}:${d.name}`}
						data-dep={d.name}
						data-res={d.satisfied ? 'satisfied' : d.resolution}
					>
						<Fact name={`${kindWord(d.kind)} ${d.name}`}>{depState(d)}</Fact>
					</li>
				))}
			</ul>
		</div>
	);
}

/** Where a placed primitive lands in a scope, for the done list. */
function placedPath(scope: ClaudeStoreScope, scopeLabel: string, kind: string, name: string) {
	const root = scope === 'workspace' ? '~' : scopeLabel;
	if (kind === 'hook' || kind === 'mcp') return `${root}/.claude/settings.json`;
	return `${root}/.claude/${kind}s/${name}`;
}

/** What was added and where, and what was left as it was. */
function PlacedList({
	outcome,
	scopeLabel,
}: {
	outcome: PrimitiveInstallOutcome;
	scopeLabel: string;
}) {
	return (
		<div data-placed>
			{outcome.placed.map((p) => (
				<div key={`p:${p.kind}:${p.name}`} data-placed-item={p.name}>
					<Fact name={p.name}>
						<code className="font-mono text-xs">
							{placedPath(outcome.scope, scopeLabel, p.kind, p.name)}
						</code>
					</Fact>
				</div>
			))}
			{outcome.alsoEnabled.map((p) => (
				<div key={`e:${p.kind}:${p.name}`} data-also-enabled={p.name}>
					<Fact name={p.name}>was installed, now also on in {scopeLabel}</Fact>
				</div>
			))}
			{outcome.leftInPlace.map((p) => (
				<div key={`l:${p.kind}:${p.name}`} data-left={p.name}>
					<Fact name={p.name}>was installed, left as it is</Fact>
				</div>
			))}
		</div>
	);
}

/** "statement-checker is ready in royalti-co, with 2 more". */
function doneTitle(name: string, scopeLabel: string, outcome: PrimitiveInstallOutcome): string {
	const extra = outcome.placed.length - 1 + outcome.alsoEnabled.length;
	return `${name} is ready in ${scopeLabel}${extra > 0 ? `, with ${extra} more` : ''}`;
}

function scopeLabelOf(scope: ClaudeStoreScope, projectLabel: string): string {
	return scope === 'workspace' ? 'every project' : projectLabel;
}

const FOOT =
	'flex flex-none flex-wrap items-center gap-2 border-t border-border-soft px-5 py-3 text-[13px]';
const BODY = 'min-h-0 flex-1 overflow-y-auto px-5 py-5';

function Working({ children }: { children: ReactNode }) {
	return (
		<p role="status" data-stage className="flex w-full items-center gap-2 text-muted-foreground">
			<span
				aria-hidden
				className="h-3 w-3 animate-spin rounded-full border-2 border-[var(--edge)] border-t-transparent motion-reduce:animate-none"
			/>
			{children}
		</p>
	);
}

// ─── Catalog sheet ───────────────────────────────────────────────────────────

type CatalogRun =
	| { step: 'idle' }
	| { step: 'installing'; stage: PrimitiveInstallStage; scope: StoreInstallScope }
	| { step: 'done'; outcome: PrimitiveInstallOutcome }
	| { step: 'error'; error: string; mismatch: boolean };

export function CatalogSheet({
	row,
	closure,
	projectLabel,
	onClose,
	onInstall,
	onUpdate,
	updating,
	updateError,
	onRecheckCatalog,
	onOpenInstalled,
	disabledReason,
}: {
	row: NgwaCatalogRow;
	closure: readonly ConsentDep[];
	projectLabel: string;
	onClose: () => void;
	onInstall?: (
		row: NgwaCatalogRow,
		scope: StoreInstallScope,
		onStage: (s: PrimitiveInstallStage) => void
	) => Promise<PrimitiveInstallOutcome>;
	onUpdate?: (row: NgwaCatalogRow) => void;
	updating: boolean;
	updateError: string | null;
	onRecheckCatalog?: () => void;
	onOpenInstalled?: (name: string) => void;
	disabledReason?: string;
}) {
	const e = row.entry;
	const pin = catalogPin(e);
	const settingsKind = e.kind === 'hook' || e.kind === 'mcp';
	const [asking, setAsking] = useState(false);
	const [run, setRun] = useState<CatalogRun>({ step: 'idle' });
	const consents = useMemo<InstallConsent[]>(
		() => [
			...runsByItself(e.kind),
			...extraConsents(closure, row.name),
		],
		[e.kind, closure, row.name]
	);
	// A hook or an MCP server runs a process of its own, so it can reach the web;
	// the other primitive kinds (skill, command, agent, bundle) cannot.
	const webNote = webAccessNote(
		settingsKind,
		consents.some((c) => c.id === 'net' || c.id.startsWith('net:'))
	);
	const busy = run.step === 'installing';
	const blocked = onInstall ? null : (disabledReason ?? NOT_AVAILABLE_ON_SERVER_YET);

	async function install(scope: StoreInstallScope) {
		if (!onInstall || busy) return;
		setRun({ step: 'installing', stage: 'fetch', scope });
		try {
			const outcome = await onInstall(row, scope, (stage) =>
				setRun((r) => (r.step === 'installing' ? { ...r, stage } : r))
			);
			setRun({ step: 'done', outcome });
		} catch (err) {
			setRun({ step: 'error', error: errText(err), mismatch: isObaPinMismatch(err) });
		}
	}

	const pinText = pin?.sha ? shortSha(pin.sha) : pin?.hash ? pin.hash.slice(0, 19) : null;
	const about = [
		`${kindWord(row.kind)}${row.publisher ? ` by ${row.publisher}` : ''}`,
		`version ${row.version}`,
		'unsigned',
	].join(', ');

	return (
		<>
			<div className={BODY} data-catalog-sheet>
				<PanelHead title={row.name} about={about} onClose={onClose} />
				{run.step === 'done' ? (
					<div className="flex flex-col gap-3 pt-4">
						<p role="status" className="text-sm font-semibold" data-install-done>
							{doneTitle(row.name, scopeLabelOf(run.outcome.scope, projectLabel), run.outcome)}
						</p>
						<PlacedList
							outcome={run.outcome}
							scopeLabel={scopeLabelOf(run.outcome.scope, projectLabel)}
						/>
					</div>
				) : (
					<>
						<p className="pt-3 text-[13px] text-foreground">
							{row.description ?? 'It doesn’t say what it does.'}
						</p>
						{run.step === 'error' && (
							<div className="pt-4">
								<Note
									tone="danger"
									data-install-error=""
									title={
										run.mismatch
											? 'The files changed since they were listed'
											: `Couldn’t install ${row.name}`
									}
								>
									{run.mismatch
										? `The Store’s list names ${pinText ?? 'one exact version'}, and that isn’t what is there now. Nothing was installed. Check the list again: it may have moved to a newer version.`
										: 'Check that you are connected, then try again.'}
									<code className="block pt-1.5 font-mono text-xs">{run.error}</code>
								</Note>
							</div>
						)}
						<div className="pt-5">
							<SideHeading>It will be able to</SideHeading>
							<p className="text-[13px] text-muted-foreground">
								{settingsKind
									? 'Run on this computer by itself, with everything your account can do.'
									: 'Nothing of its own. It can only ask an agent, and the agent’s own limits apply.'}
							</p>
							<BringsAlong deps={closure} name={row.name} />
							<SideHeading>How we know it is {row.name}</SideHeading>
							<ObaTrust entry={e} />
							<SideHeading>Updates</SideHeading>
							<p className="text-[13px] text-muted-foreground" data-updates-policy>
								{pin
									? 'It moves to a newer version only when the Store’s list does.'
									: 'It follows its source by itself. You can turn that off on its page.'}
							</p>
						</div>
					</>
				)}
			</div>

			<div className={FOOT} data-sheetfoot>
				{busy && (
					<Working>
						{run.stage === 'fetch'
							? `Getting ${row.name}`
							: `Adding it to ${run.scope === 'personal' ? 'every project' : projectLabel}`}
					</Working>
				)}
				{updating && <Working>Updating to {pinText}</Working>}
				{updateError && (
					<p role="alert" data-action-error className="w-full text-[var(--danger-text)]">
						{isObaPinMismatch(updateError)
							? `Not updated. ${pinText} isn’t what is there now. `
							: 'Not updated. '}
						{updateError}
					</p>
				)}
				{run.step === 'done' ? (
					onOpenInstalled && (
						<PanelButton kind="primary" onClick={() => onOpenInstalled(row.name)}>
							Show it in Installed
						</PanelButton>
					)
				) : run.step === 'error' && run.mismatch ? (
					<PanelButton
						kind="primary"
						data-recheck=""
						onClick={() => {
							setRun({ step: 'idle' });
							onRecheckCatalog?.();
						}}
					>
						Check the list again
					</PanelButton>
				) : row.isUpdate ? (
					<PanelButton
						kind="primary"
						data-panel-update=""
						disabled={!onUpdate || updating}
						aria-busy={updating || undefined}
						title={onUpdate ? undefined : (blocked ?? undefined)}
						onClick={() => onUpdate?.(row)}
					>
						Update to {pinText}
					</PanelButton>
				) : row.installed ? (
					<p className="text-muted-foreground">Installed</p>
				) : (
					<>
						<p className="w-full text-xs text-muted-foreground" data-install-blocked={blocked ? '' : undefined}>
							{blocked ?? 'You choose which projects can use it in the next step.'}
						</p>
						<PanelButton
							kind="primary"
							data-open-install=""
							disabled={blocked !== null || busy}
							onClick={() => setAsking(true)}
						>
							{run.step === 'error' ? 'Try again' : `Install ${row.name}`}
						</PanelButton>
					</>
				)}
			</div>
			{asking && (
				<InstallSheet
					name={row.name}
					subtitle={row.description}
					about={about}
					consents={consents}
					webNote={webNote}
					brings={
						closure.length > consents.length - (settingsKind ? 1 : 0)
							? `It brings along ${closure.map((d) => d.name).join(', ')}.`
							: null
					}
					projectLabel={projectLabel}
					blocked={blocked}
					onInstall={(s) => void install(s)}
					onClose={() => setAsking(false)}
				/>
			)}
		</>
	);
}

// ─── Add from URL ────────────────────────────────────────────────────────────

/** Strip a pasted `npx skills add ` prefix. */
export function normalizeSource(u: string): string {
	return u.trim().replace(/^npx\s+skills\s+add\s+/i, '');
}

/** True when the source is an `owner/repo` spec (npx), not a git URL. */
export function isNpxSpec(u: string): boolean {
	const s = normalizeSource(u);
	return (
		!!s &&
		!/^(https?:|git@|file:|ssh:)/.test(s) &&
		/^[\w.-]+\/[\w.-]+$/.test(s.replace(/^github:/, ''))
	);
}

/** The vault name a source suggests: its last path segment, `.git` dropped. */
export function nameFromSource(u: string): string {
	return (
		normalizeSource(u)
			.replace(/\.git$/, '')
			.replace(/\/+$/, '')
			.split(/[/:]/)
			.pop() ?? ''
	);
}

type UrlKind = 'infer' | ClaudeStoreKind;
const URL_KINDS: Array<[UrlKind, string]> = [
	['infer', 'Work it out'],
	['skill', 'A skill'],
	['agent', 'An agent'],
	['command', 'A command'],
	['hook', 'A hook'],
	['mcp', 'A tool'],
];

/** Why a kind can't be chosen for this source, or null. N-A made hook and
 *  mcp installable from git; npx (`npx skills add`) installs skills only. */
export function urlKindBlock(kind: UrlKind, npx: boolean): string | null {
	if (!npx || kind === 'infer' || kind === 'skill') return null;
	return 'npx can only bring skills. Use a git address for anything else.';
}

type UrlStep =
	| { step: 'empty' }
	| { step: 'resolving' }
	| { step: 'error'; error: string; mismatch: ResolvedSource | null }
	| { step: 'resolved'; r: ResolvedSource; installError: string | null }
	| {
			step: 'installing';
			r: ResolvedSource;
			stage: PrimitiveInstallStage;
			scope: StoreInstallScope;
	  }
	| { step: 'done'; r: ResolvedSource; outcome: PrimitiveInstallOutcome };

const STAGE_MS = 1200;

export function AddUrlSheet({
	initialSource = '',
	projectLabel,
	catalog,
	installedKeys,
	disabledReason,
	sourceBlock,
	onClose,
	onResolve,
	onInstall,
	onOpenInstalled,
}: {
	/** Carried in from an empty search. */
	initialSource?: string;
	projectLabel: string;
	catalog: readonly PrimitiveCatalogEntry[];
	/** `${kind}:${name}` of the vault, for the closure's "already installed". */
	installedKeys: ReadonlySet<string>;
	disabledReason?: string;
	/** Why this host cannot install the pasted source (a local path in a
	 *  browser session), or `null`. Disables Resolve with that reason. */
	sourceBlock?: (raw: string) => string | null;
	onClose: () => void;
	onResolve?: (
		url: string,
		opts: { kind: ClaudeStoreKind | null; name: string | null; gitRef: string | null }
	) => Promise<ResolvedSource>;
	onInstall?: (
		resolved: ResolvedSource,
		scope: StoreInstallScope,
		onStage: (s: PrimitiveInstallStage) => void
	) => Promise<PrimitiveInstallOutcome>;
	onOpenInstalled?: (name: string) => void;
}) {
	const [source, setSource] = useState(initialSource);
	const [kind, setKind] = useState<UrlKind>('infer');
	const [name, setName] = useState(nameFromSource(initialSource));
	const [nameTouched, setNameTouched] = useState(false);
	const [ref, setRef] = useState('');
	const [state, setState] = useState<UrlStep>({ step: 'empty' });
	const [resolveStage, setResolveStage] = useState(0);
	const [ticked, setTicked] = useState<Record<string, boolean>>({});
	const [asking, setAsking] = useState(false);
	const sourceRef = useRef<HTMLInputElement | null>(null);

	const src = normalizeSource(source);
	const npx = isNpxSpec(source);
	// A source this host would refuse (a local path in a browser session) is
	// stopped here, with its reason, rather than failing after the click.
	const blockedSource = src ? (sourceBlock?.(src) ?? null) : null;
	const locked = state.step === 'resolving' || state.step === 'installing' || state.step === 'done';
	const inputsVisible =
		state.step === 'empty' || state.step === 'resolving' || state.step === 'error';

	useEffect(() => {
		if (state.step === 'empty') sourceRef.current?.focus();
	}, [state.step]);

	// The resolving button walks its stages; the backend call is one command,
	// so the last stage holds until it answers.
	useEffect(() => {
		if (state.step !== 'resolving') return;
		setResolveStage(0);
		const t = setInterval(() => setResolveStage((s) => Math.min(s + 1, 2)), STAGE_MS);
		return () => clearInterval(t);
	}, [state.step]);

	function onSourceChange(v: string) {
		setSource(v);
		if (!nameTouched) setName(nameFromSource(v));
		if (urlKindBlock(kind, isNpxSpec(v))) setKind('infer');
	}

	async function resolve() {
		if (!onResolve || !src || locked || blockedSource) return;
		setState({ step: 'resolving' });
		setTicked({});
		try {
			const r = await onResolve(src, {
				kind: kind === 'infer' ? null : kind,
				name: name.trim() || null,
				gitRef: npx ? null : ref.trim() || null,
			});
			setState({ step: 'resolved', r, installError: null });
		} catch (err) {
			setState({ step: 'error', error: errText(err), mismatch: null });
		}
	}

	async function install(r: ResolvedSource, scope: StoreInstallScope) {
		if (!onInstall) return;
		setState({ step: 'installing', r, stage: 'fetch', scope });
		try {
			const outcome = await onInstall(r, scope, (stage) =>
				setState((s) => (s.step === 'installing' ? { ...s, stage } : s))
			);
			setState({ step: 'done', r, outcome });
		} catch (err) {
			if (isObaPinMismatch(err)) setState({ step: 'error', error: errText(err), mismatch: r });
			else setState({ step: 'resolved', r, installError: errText(err) });
		}
	}

	function addAnother() {
		setSource('');
		setName('');
		setNameTouched(false);
		setRef('');
		setKind('infer');
		setTicked({});
		setState({ step: 'empty' });
	}

	const r =
		state.step === 'resolved' || state.step === 'installing' || state.step === 'done'
			? state.r
			: null;

	const closure = useMemo<ConsentDep[]>(() => {
		if (!r) return [];
		const pseudo: PrimitiveCatalogEntry = {
			kind: r.kind,
			name: r.name,
			version: r.sha ?? '',
			description: r.description,
			source: r.source,
			url: r.url,
			requires: r.requires,
		};
		return resolveCatalogClosure(pseudo, catalog, installedKeys);
	}, [r, catalog, installedKeys]);
	const extra = extraConsentDeps(closure);
	const pinText = r ? (r.sha ? shortSha(r.sha) : r.hash.slice(0, 19)) : '';
	const consentIds = ['src', ...extra.map((d) => `dep:${d.name}`)];
	const left = consentIds.filter((id) => !ticked[id]).length;
	const resolveSteps = npx
		? ['Getting it with npx', 'Looking for the skill', 'Reading what it needs']
		: ['Getting a copy', 'Looking for what you named', 'Reading what it needs'];
	const shortSource = (u: string) => u.replace(/^https?:\/\//, '').replace(/\.git$/, '');
	const field =
		'h-[34px] w-full rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-base)] px-2.5 text-[13px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring read-only:opacity-70 disabled:opacity-70';
	const label = 'flex flex-col gap-1 text-[13px] font-medium';
	const hint = 'text-xs font-normal text-muted-foreground';

	let body: ReactNode;
	let foot: ReactNode;
	if (inputsVisible) {
		const mismatch = state.step === 'error' ? state.mismatch : null;
		body = (
			<>
				<PanelHead title="Add from URL" about="A skill, agent, command, hook or tool" onClose={onClose} />
				<div className="flex flex-col gap-4 pt-5">
					<label className={label}>
						Git address or npx name
						<input
							ref={sourceRef}
							data-urlinput
							placeholder="github.com/owner/repo"
							value={source}
							readOnly={locked}
							onChange={(e) => onSourceChange(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === 'Enter') {
									e.preventDefault();
									void resolve();
								}
							}}
							className={field}
						/>
						<span className={hint} data-route>
							{src
								? npx
									? 'This will use npx, which can only bring skills.'
									: 'This will get a copy with git.'
								: 'It has to be public for now.'}
						</span>
						{blockedSource && (
							<span role="alert" data-source-blocked className="text-xs font-normal text-[var(--danger-text)]">
								{blockedSource}
							</span>
						)}
					</label>
					<details className="group" open={state.step === 'error' || nameTouched || undefined}>
						<summary className="cursor-pointer rounded-[var(--radius-xs)] text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
							If it holds more than one thing
						</summary>
						<div className="flex flex-col gap-3 pt-3">
							<label className={label}>
								What to look for
								<select
									data-urlkind
									value={kind}
									disabled={locked}
									onChange={(e) => setKind(e.target.value as UrlKind)}
									className={field}
								>
									{URL_KINDS.map(([k, text]) => (
										<option key={k} value={k} disabled={Boolean(urlKindBlock(k, npx))}>
											{text}
										</option>
									))}
								</select>
								{npx && <span className={hint}>{urlKindBlock('agent', true)}</span>}
							</label>
							<label className={label}>
								Its name there
								<input
									data-urlname
									placeholder="Taken from the address"
									value={name}
									readOnly={locked}
									onChange={(e) => {
										setName(e.target.value);
										setNameTouched(true);
									}}
									className={field}
								/>
							</label>
							{!npx && (
								<label className={label}>
									Branch, tag or commit
									<input
										data-urlref
										placeholder="The main one"
										value={ref}
										readOnly={locked}
										onChange={(e) => setRef(e.target.value)}
										className={field}
									/>
								</label>
							)}
						</div>
					</details>
					{state.step === 'error' && (
						<Note
							tone="danger"
							data-url-error=""
							title={mismatch ? 'It changed since you looked it up' : 'Nothing to install was found there'}
						>
							{mismatch
								? 'What you looked at isn’t what is there now. Nothing was installed. Look it up again to see what it is today.'
								: 'If it holds an agent or a command, say so under “If it holds more than one thing”, and give its name there. Nothing was installed.'}
							<code data-backend-error className="block pt-1.5 font-mono text-xs">
								{state.error}
							</code>
						</Note>
					)}
				</div>
			</>
		);
		foot = (
			<>
				{state.step === 'resolving' && <Working>{resolveSteps[resolveStage]}</Working>}
				<PanelButton
					kind="primary"
					data-resolve=""
					disabled={!src || !onResolve || state.step === 'resolving' || Boolean(blockedSource)}
					aria-busy={state.step === 'resolving' || undefined}
					title={blockedSource ?? undefined}
					onClick={() => void resolve()}
				>
					{state.step === 'error' ? 'Look it up again' : 'Look it up'}
				</PanelButton>
				<span className="text-xs text-muted-foreground">Nothing is installed yet.</span>
			</>
		);
	} else if (state.step === 'done' && r) {
		const scopeLabel = scopeLabelOf(state.outcome.scope, projectLabel);
		body = (
			<>
				<PanelHead title={r.name} about={kindWord(r.kind)} onClose={onClose} />
				<div className="flex flex-col gap-3 pt-4">
					<p role="status" className="text-sm font-semibold" data-install-done>
						{doneTitle(r.name, scopeLabel, state.outcome)}
					</p>
					<PlacedList outcome={state.outcome} scopeLabel={scopeLabel} />
					<p className="text-muted-foreground">It stays on this exact copy until you update it.</p>
				</div>
			</>
		);
		foot = (
			<>
				{onOpenInstalled && (
					<PanelButton kind="primary" onClick={() => onOpenInstalled(r.name)}>
						Show it in Installed
					</PanelButton>
				)}
				<PanelButton kind="outline" onClick={addAnother}>
					Add another
				</PanelButton>
			</>
		);
	} else if (r) {
		const installing = state.step === 'installing';
		const installError = state.step === 'resolved' ? state.installError : null;
		const blocked = onInstall ? null : (disabledReason ?? NOT_AVAILABLE_ON_SERVER_YET);
		const from = shortSource(r.url);
		body = (
			<>
				<PanelHead
					title={r.name}
					about={`${kindWord(r.kind)}, ${r.files.length} ${plural(r.files.length, 'file')}`}
					onClose={onClose}
				/>
				{r.description && <p className="pt-3 text-[13px]">{r.description}</p>}
				<div className="pt-4">
					<Note tone="waiting" data-unsigned-warning="" title={`${r.name} is unsigned`}>
						Nobody has checked who wrote it. Every session that uses it follows what it says, with
						whatever you already let your agents do. Ikenga keeps you on this exact copy,{' '}
						<code className="font-mono text-xs">{pinText}</code>, until you update it.
					</Note>
				</div>
				<div className="pt-5">
					<SideHeading>What was found</SideHeading>
					<div data-resolved-source>
						<Fact name={r.source === 'git' ? 'From git' : 'From npx'}>
							<code className="font-mono text-xs">{from}</code>
						</Fact>
					</div>
					{r.files.length > 0 && (
						<details>
							<summary className="cursor-pointer rounded-[var(--radius-xs)] py-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
								See its files
							</summary>
							<ul className="max-h-40 overflow-y-auto font-mono text-xs">
								{r.files.map((f) => (
									<li key={f} className="[overflow-wrap:anywhere]">
										{f}
									</li>
								))}
							</ul>
						</details>
					)}
					<BringsAlong deps={closure} name={r.name} />
				</div>
				<div className="flex flex-col gap-2 pt-5">
					<TrustTick
						id="src"
						title={`I trust ${from}`}
						detail="Needed before you can install"
						checked={Boolean(ticked.src) || installing}
						disabled={installing}
						onChange={(v) => setTicked((t) => ({ ...t, src: v }))}
					/>
					{extra.map((d) => (
						<TrustTick
							key={d.name}
							id={`dep:${d.name}`}
							title={`I trust ${d.name} too`}
							detail={`It comes along, from ${depProvenance(d)}`}
							checked={Boolean(ticked[`dep:${d.name}`]) || installing}
							disabled={installing}
							onChange={(v) => setTicked((t) => ({ ...t, [`dep:${d.name}`]: v }))}
						/>
					))}
				</div>
			</>
		);
		foot = (
			<>
				{installing && (
					<Working>
						{state.stage === 'fetch'
							? `Getting ${r.name}`
							: `Adding it to ${state.scope === 'personal' ? 'every project' : projectLabel}`}
					</Working>
				)}
				{installError && (
					<p role="alert" data-action-error className="w-full text-[var(--danger-text)]">
						Not installed. {installError}
					</p>
				)}
				{(blocked || left > 0) && (
					<p className="w-full text-xs text-muted-foreground" data-install-blocked>
						{blocked ?? (left === 1 ? 'Tick the box first.' : `Tick all ${consentIds.length} boxes first.`)}
					</p>
				)}
				<PanelButton
					kind="primary"
					data-open-install=""
					disabled={blocked !== null || left > 0 || installing}
					onClick={() => setAsking(true)}
				>
					Choose where it works
				</PanelButton>
				{state.step === 'resolved' && (
					<PanelButton kind="quiet" data-edit="" onClick={() => setState({ step: 'empty' })}>
						Change the address
					</PanelButton>
				)}
			</>
		);
	}

	return (
		<>
			<div className={BODY} data-addurl-sheet data-state={state.step}>
				{body}
			</div>
			<div className={FOOT} data-sheetfoot>
				{foot}
			</div>
			{asking && r && (
				<InstallSheet
					name={r.name}
					subtitle={r.description}
					about={`${kindWord(r.kind)} · unsigned · ${pinText}`}
					consents={[...runsByItself(r.kind), ...extraConsents(closure, r.name)]}
					webNote={webAccessNote(
						r.kind === 'hook' || r.kind === 'mcp',
						extraConsents(closure, r.name).some(
							(c) => c.id === 'net' || c.id.startsWith('net:')
						)
					)}
					projectLabel={projectLabel}
					onInstall={(s) => void install(r, s)}
					onClose={() => setAsking(false)}
				/>
			)}
		</>
	);
}

function TrustTick({
	id,
	title,
	detail,
	checked,
	disabled,
	onChange,
}: {
	id: string;
	title: string;
	detail: string;
	checked: boolean;
	disabled: boolean;
	onChange: (v: boolean) => void;
}) {
	return (
		<label className="flex cursor-pointer items-start gap-3 rounded-[var(--radius-sm)] border border-[var(--edge)] px-3.5 py-2.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
			<input
				type="checkbox"
				data-consent={id}
				checked={checked}
				disabled={disabled}
				onChange={(e) => onChange(e.target.checked)}
				className="mt-0.5 h-4 w-4 flex-none accent-[var(--primary)] outline-none"
			/>
			<span className="flex min-w-0 flex-col gap-0.5">
				<span className="font-medium [overflow-wrap:anywhere]">{title}</span>
				<span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</span>
			</span>
		</label>
	);
}
