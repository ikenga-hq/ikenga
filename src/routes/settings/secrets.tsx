import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import {
	FolderKanban,
	KeyRound,
	Layers,
	Lock,
	LockKeyhole,
	LockOpen,
	Package,
	Pencil,
	Plus,
	ShieldAlert,
	Trash2,
} from 'lucide-react';
import { type KeyboardEvent, useCallback, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { cn } from '@/components/ui/utils';
import {
	quarantinedSecretsQueryOptions,
	secretsLockStateQueryOptions,
	useDeleteScopedSecret,
	useLockSecrets,
	useSetScopedSecret,
	vaultKeysScopedQueryOptions,
	vaultStatusQueryOptions,
} from '@/lib/queries/secrets';
import { SettingsBody } from '@/shell/settings/section';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	isRemoteWebSession,
	pkgKernelStatus,
	secretsDefaultNames,
	secretsIndexNames,
	type VaultScope,
} from '@/lib/tauri-cmd';
import { currentShare } from '@/lib/transport';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { currentPrincipal } from '@/lib/transport/t1-session';
import {
	hasPassphraseLayer,
	PrincipalAxis,
	type SecretLayer,
	scopeDisabledReason,
	secretLayer,
	settledLayerNames,
	type VaultAxis,
	vaultAxis,
} from '@/shell/secrets/principal-axis';
import { NeedsReentryGroup } from '@/shell/secrets/needs-reentry';
import { useUnlockSheet } from '@/shell/secrets/unlock-sheet';

type TabKind = 'workspace' | 'project' | 'pkg';

function SecretsPage() {
	// WP-76 (D-03 principal axis on remote): whose vault this is. In a shared
	// project the secrets arms are never reachable (owner-class, G-ACCESS
	// §4.1), so nothing is queried.
	const remote = isRemoteWebSession();
	const share = remote ? currentShare() : null;
	const status = useQuery({ ...vaultStatusQueryOptions(), enabled: !share });
	const lock = useQuery({
		...secretsLockStateQueryOptions(),
		refetchInterval: 5_000,
		enabled: !share,
	});
	const axis: VaultAxis = vaultAxis({ remote, mode: status.data?.mode, share });
	const vaultAvailable = status.data?.available === true;
	const configured = lock.data?.configured ?? false;
	const locked = lock.data?.locked ?? true;
	// The operator default (a T0 daemon in a browser) has no lock family: it
	// is always readable and never writable from here.
	const readOnlyDefault = axis === 'operator' && vaultAvailable;
	const vaultUnlocked = (vaultAvailable && configured && !locked) || readOnlyDefault;
	const writable = vaultUnlocked && !readOnlyDefault;

	// Secrets a partly failed keychain migration left behind. Names only.
	const quarantineQuery = useQuery({ ...quarantinedSecretsQueryOptions(), enabled: !share });

	const activeProjectId = useShellStore((s) => s.activeProjectId);
	const projects = useShellStore((s) => s.projects);

	const [tab, setTab] = useState<TabKind>('workspace');
	const [projectId, setProjectId] = useState(activeProjectId);
	const [pkgId, setPkgId] = useState('');
	const pkgsQuery = useQuery({
		queryKey: ['pkg-kernel', 'status', 'for-secrets'],
		queryFn: () => pkgKernelStatus(),
		staleTime: 30_000,
	});
	const pkgs = pkgsQuery.data?.installed ?? [];
	const effectivePkgId = pkgId || pkgs[0]?.id || '';

	const scope: VaultScope = useMemo(() => {
		if (tab === 'workspace') return { kind: 'workspace' };
		if (tab === 'project')
			return { kind: 'project', id: projectId || activeProjectId || 'default' };
		return { kind: 'pkg', id: effectivePkgId };
	}, [tab, projectId, activeProjectId, effectivePkgId]);

	const canQuery = (tab !== 'pkg' || !!effectivePkgId) && scopeDisabledReason(axis, tab) === null;
	const keysQuery = useQuery({
		...vaultKeysScopedQueryOptions(scope),
		enabled: canQuery && vaultUnlocked,
	});

	// WP76-R3: on your own store the Workspace list includes the operator
	// default's keys; the store's own names tell the layers apart.
	const layered = axis === 'principal' && tab === 'workspace';
	const indexQuery = useQuery({
		queryKey: ['secrets', 'index-names'] as const,
		queryFn: () => secretsIndexNames(),
		enabled: layered && vaultUnlocked,
	});
	// WP76-RV1: the default layer's own names — a bare key of yours is not
	// an override.
	const defaultsQuery = useQuery({
		queryKey: ['secrets', 'default-names'] as const,
		queryFn: () => secretsDefaultNames(),
		enabled: layered && vaultUnlocked,
	});
	const names = settledLayerNames(layered ? indexQuery.data : undefined, {
		data: layered ? defaultsQuery.data : undefined,
		isError: defaultsQuery.isError,
	});
	const layerOf = (key: string): SecretLayer =>
		secretLayer(axis, tab, key, names.indexNames, names.defaultNames);

	const [editKey, setEditKey] = useState<string | null>(null);
	const [editLayer, setEditLayer] = useState<SecretLayer>('own');
	const [addingNew, setAddingNew] = useState(false);

	// A shared project: the Owner's secrets are never reachable (§4.1).
	if (axis === 'shared') {
		return (
			<SettingsBody className="gap-5">
				<PrincipalAxis axis={axis} username={null} share={share} />
			</SettingsBody>
		);
	}

	return (
		<SettingsBody className="gap-5">
			<PrincipalAxis axis={axis} username={currentPrincipal()?.username ?? null} share={null} />

			{hasPassphraseLayer(axis) ? (
				<div data-setting="vault-lock">
					<VaultLockBanner
						available={vaultAvailable}
						configured={configured}
						unlocked={vaultUnlocked}
						error={status.data?.error ?? null}
					/>
				</div>
			) : (
				<div data-setting="vault-lock">
					<RemoteVaultBanner
						axis={axis}
						available={vaultAvailable}
						error={status.data?.error ?? null}
					/>
				</div>
			)}

			<NeedsReentryGroup entries={quarantineQuery.data ?? []} writable={writable} />

			<div data-setting="secret-scope">
				<ScopeTabList
					tab={tab}
					onTabChange={setTab}
					disabledReason={(kind) => scopeDisabledReason(axis, kind)}
				/>
			</div>

			{tab === 'project' && (
				<div className="flex items-center gap-2 text-xs text-muted-foreground">
					<span>Project:</span>
					<select
						className="rounded-md border border-input bg-background px-2 py-1 text-xs"
						value={projectId || activeProjectId}
						onChange={(e) => setProjectId(e.target.value)}
					>
						{projects
							.filter((p) => !p.archived_at)
							.map((p) => (
								<option key={p.id} value={p.id}>
									{p.display_name} {p.id === activeProjectId ? '(active)' : ''}
								</option>
							))}
					</select>
				</div>
			)}
			{tab === 'pkg' && (
				<div className="flex items-center gap-2 text-xs text-muted-foreground">
					<span>Package:</span>
					<select
						className="rounded-md border border-input bg-background px-2 py-1 text-xs"
						value={effectivePkgId}
						onChange={(e) => setPkgId(e.target.value)}
						disabled={pkgs.length === 0}
					>
						{pkgs.length === 0 ? (
							<option value="">None installed</option>
						) : (
							pkgs.map((p) => (
								<option key={p.id} value={p.id}>
									{p.id} {p.project_id ? `· project:${p.project_id}` : '· personal'}
								</option>
							))
						)}
					</select>
				</div>
			)}

			{!vaultUnlocked && (
				<div className="flex items-center gap-3 rounded-md border border-border bg-card px-4 py-6 text-sm text-muted-foreground">
					<ShieldAlert className="h-4 w-4 shrink-0" />
					<span>
						{!vaultAvailable
							? 'This computer’s keychain can’t be reached, so secrets can’t be read or saved.'
							: configured
								? 'Unlock to see, add or change secrets.'
								: 'Nothing is kept yet.'}
					</span>
				</div>
			)}

			{vaultUnlocked && (
				<div className="overflow-hidden rounded-lg border border-[var(--border-soft)] bg-card">
					<div className="flex items-center justify-between border-b border-border px-3 py-2">
						<div className="flex items-center gap-2 text-xs">
							<KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
							<span className="font-medium">
								{keysQuery.isLoading ? 'Loading…' : `${keysQuery.data?.length ?? 0} secrets`}
							</span>
						</div>
						<Button
							variant="ghost"
							size="sm"
							className="h-7 px-2 text-xs"
							onClick={() => setAddingNew(true)}
							disabled={!canQuery || !writable}
						>
							<Plus className="mr-1 h-3 w-3" /> Add a secret
						</Button>
					</div>
					{!canQuery && (
						<div className="px-3 py-6 text-center text-xs text-muted-foreground">
							Pick a package to see its secrets.
						</div>
					)}
					{canQuery && keysQuery.isError && (
						<div className="px-3 py-6 text-center text-xs text-[var(--danger-text)]">
							{(keysQuery.error as Error).message}
						</div>
					)}
					{canQuery && keysQuery.data && keysQuery.data.length === 0 && (
						<div className="px-3 py-6 text-center text-xs text-muted-foreground">
							None here yet. When a service or package needs a key, add it here.
						</div>
					)}
					<ul className="divide-y divide-border">
						{(keysQuery.data ?? []).map((k) => (
							<SecretRow
								key={k}
								scope={scope}
								name={k}
								layer={layerOf(k)}
								writable={writable}
								onEdit={() => {
									setEditLayer(layerOf(k));
									setEditKey(k);
								}}
							/>
						))}
					</ul>
				</div>
			)}

			{(addingNew || editKey) && (
				<SecretDialog
					scope={scope}
					editKey={editKey}
					overriding={editKey !== null && editLayer === 'default'}
					onClose={() => {
						setAddingNew(false);
						setEditKey(null);
					}}
				/>
			)}
		</SettingsBody>
	);
}

function VaultLockBanner({
	available,
	configured,
	unlocked,
	error,
}: {
	available: boolean;
	configured: boolean;
	unlocked: boolean;
	error: string | null;
}) {
	const unlockSheet = useUnlockSheet();
	const lockMutation = useLockSecrets();
	return (
		<div
			className={cn(
				'flex flex-wrap items-center gap-3 rounded-md border px-3 py-2.5 text-xs',
				!available
					? 'border-[var(--danger-mark)] bg-[var(--danger-wash)] text-foreground'
					: unlocked
						? 'border-border bg-[var(--live-wash)] text-foreground'
						: 'border-[var(--achievement-mark)] bg-[var(--achievement-wash)] text-foreground'
			)}
		>
			{unlocked ? (
				<LockOpen className="h-3.5 w-3.5 shrink-0" />
			) : (
				<ShieldAlert className="h-3.5 w-3.5 shrink-0" />
			)}
			<span className="min-w-0 flex-1">
				{!available
					? `Couldn’t open your secrets: ${error ?? 'no reason given'}.`
					: !configured
						? 'Choose a passphrase to start keeping secrets. If you lose it, nobody can get them back.'
						: unlocked
							? 'Unlocked. Locks by itself after 5 minutes without use.'
							: 'Locked. Agents that need a key wait until you unlock.'}
			</span>
			{available && (
				<div className="flex shrink-0 items-center gap-1.5">
					{configured && unlocked && (
						<Button
							variant="outline"
							size="sm"
							className="h-6 gap-1 px-2 text-xs"
							disabled={lockMutation.isPending}
							title="Lock the vault now; re-enter the passphrase to read or change secrets"
							onClick={() => lockMutation.mutate(undefined)}
						>
							<Lock className="h-3 w-3" />
							{lockMutation.isPending ? 'Locking…' : 'Lock now'}
						</Button>
					)}
					{configured && !unlocked && (
						<Button
							variant="outline"
							size="sm"
							className="h-6 gap-1 px-2 text-xs"
							onClick={() => unlockSheet.open('unlock')}
						>
							<LockOpen className="h-3 w-3" />
							Unlock
						</Button>
					)}
					<Button
						variant="outline"
						size="sm"
						className="h-6 gap-1 px-2 text-xs"
						title={available ? undefined : 'The vault is unavailable in this session'}
						onClick={() => unlockSheet.open(configured ? 'unlock' : 'set')}
					>
						<LockKeyhole className="h-3 w-3" />
						{configured ? 'Passphrase…' : 'Choose a passphrase'}
					</Button>
				</div>
			)}
		</div>
	);
}

/** The remote vaults' banner (WP-76): no passphrase layer to show. */
function RemoteVaultBanner({
	axis,
	available,
	error,
}: {
	axis: VaultAxis;
	available: boolean;
	error: string | null;
}) {
	return (
		<div
			data-vault-banner={axis}
			className={cn(
				'flex flex-wrap items-center gap-3 rounded-md border px-3 py-2.5 text-xs',
				available
					? 'border-border bg-card text-foreground'
					: 'border-[var(--danger-mark)] bg-[var(--danger-wash)] text-foreground'
			)}
		>
			{available ? (
				<LockOpen className="h-3.5 w-3.5 shrink-0" />
			) : (
				<ShieldAlert className="h-3.5 w-3.5 shrink-0" />
			)}
			<span className="min-w-0 flex-1">
				{!available
					? `Couldn’t open your secrets: ${error ?? 'no reason given'}.`
					: axis === 'principal'
						? 'Your store is open: the server holds its key for you, so there is nothing to unlock or lock.'
						: 'Read-only: these are the operator defaults set on the host.'}
			</span>
		</div>
	);
}

const TAB_ITEMS: Array<{ kind: TabKind; label: string; icon: React.ReactNode }> = [
	{ kind: 'workspace', label: 'Every project', icon: <Layers className="h-3.5 w-3.5" /> },
	{ kind: 'project', label: 'One project', icon: <FolderKanban className="h-3.5 w-3.5" /> },
	{ kind: 'pkg', label: 'One package', icon: <Package className="h-3.5 w-3.5" /> },
];

function ScopeTabList({
	tab,
	onTabChange,
	disabledReason = () => null,
}: {
	tab: TabKind;
	onTabChange: (t: TabKind) => void;
	/** WP-76: why a scope isn't available on this vault (remote axis). */
	disabledReason?: (t: TabKind) => string | null;
}) {
	const listRef = useRef<HTMLDivElement | null>(null);

	const focusTab = useCallback((kind: TabKind) => {
		requestAnimationFrame(() => {
			listRef.current?.querySelector<HTMLElement>(`[data-tab="${kind}"]`)?.focus();
		});
	}, []);

	const onKeyDown = useCallback(
		(e: KeyboardEvent<HTMLDivElement>) => {
			if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
			const pos = TAB_ITEMS.findIndex((i) => i.kind === tab);
			let next = pos;
			if (e.key === 'ArrowRight') next = Math.min(pos + 1, TAB_ITEMS.length - 1);
			else if (e.key === 'ArrowLeft') next = Math.max(pos - 1, 0);
			else if (e.key === 'Home') next = 0;
			else if (e.key === 'End') next = TAB_ITEMS.length - 1;
			const target = TAB_ITEMS[next];
			if (!target || target.kind === tab || disabledReason(target.kind) !== null) {
				e.preventDefault();
				return;
			}
			e.preventDefault();
			onTabChange(target.kind);
			focusTab(target.kind);
		},
		[tab, onTabChange, focusTab, disabledReason]
	);

	return (
		<div
			ref={listRef}
			role="tablist"
			aria-label="Which secrets"
			onKeyDown={onKeyDown}
			className="flex items-center gap-1 rounded-md border border-border bg-card p-1"
		>
			{TAB_ITEMS.map((item) => {
				const active = tab === item.kind;
				const why = disabledReason(item.kind);
				return (
					<button
						key={item.kind}
						type="button"
						role="tab"
						aria-selected={active}
						data-tab={item.kind}
						tabIndex={active ? 0 : -1}
						disabled={why !== null}
						title={why ?? undefined}
						onClick={() => onTabChange(item.kind)}
						className={cn(
							// min-h off the shared tab-height token, not a hardcoded px
							// value — see the comment on the Personal/Project scope
							// switch in shell/settings/header.tsx.
							'inline-flex min-h-[var(--tab-h)] items-center gap-1.5 rounded px-3 py-1 text-xs font-medium transition-colors',
							'outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-primary',
							active
								? 'bg-accent text-accent-foreground'
								: 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
							'disabled:cursor-not-allowed disabled:opacity-50'
						)}
					>
						{item.icon}
						{item.label}
					</button>
				);
			})}
		</div>
	);
}

function SecretRow({
	scope,
	name,
	layer,
	writable,
	onEdit,
}: {
	scope: VaultScope;
	name: string;
	/** WP76-R3: which layer the key comes from (principal axis). */
	layer: SecretLayer;
	writable: boolean;
	onEdit: () => void;
}) {
	const qc = useQueryClient();
	const delMut = useDeleteScopedSecret();

	return (
		<li
			data-secret-layer={layer}
			className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-3 py-2 text-xs"
		>
			<div className="min-w-0">
				<div className="flex min-w-0 items-center gap-2">
					<span className="truncate font-mono font-medium text-foreground">{name}</span>
					{layer !== 'own' && (
						<span
							className="shrink-0 rounded border border-border px-1.5 py-px font-mono text-xs text-muted-foreground"
							title={
								layer === 'default'
									? 'Set on the host by the operator (IKENGA_SECRET_*). Read-only from here.'
									: 'Your value, over an operator default of the same name.'
							}
						>
							{layer === 'default' ? 'operator default' : 'your override'}
						</span>
					)}
				</div>
			</div>
			<div className="flex items-center gap-1">
				{writable && layer === 'default' && (
					<Button
						variant="ghost"
						size="sm"
						className="h-6 px-2 text-xs"
						onClick={onEdit}
						aria-label={`Override ${name} with a value of your own`}
						title="Set a value of your own; the operator default stays on the host"
					>
						Override
					</Button>
				)}
				{writable && layer !== 'default' && (
					<>
						<Button
							variant="ghost"
							size="sm"
							className="h-6 px-2 text-xs"
							onClick={onEdit}
							aria-label={`Replace ${name}`}
						>
							<Pencil className="h-3 w-3" />
						</Button>
						<Button
							variant="ghost"
							size="sm"
							className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
							onClick={async () => {
								const ok = await confirmDialog(
									layer === 'override'
										? 'The one set by whoever runs this server is used again.'
										: `Anything that uses ${name} stops working until you add it again. Ikenga keeps no copy.`,
									{
										title: layer === 'override' ? 'Remove your override' : `Remove ${name}?`,
										kind: 'warning',
									}
								);
								if (!ok) return;
								delMut.mutate(
									{ scope, key: name },
									{ onSuccess: () => qc.invalidateQueries({ queryKey: ['secrets'] }) }
								);
							}}
							disabled={delMut.isPending}
							aria-label={
								layer === 'override' ? `Remove your override of ${name}` : `Remove ${name}`
							}
							title={layer === 'override' ? 'Remove your override' : undefined}
						>
							<Trash2 className="h-3 w-3" />
						</Button>
					</>
				)}
			</div>
		</li>
	);
}

function SecretDialog({
	scope,
	editKey,
	overriding = false,
	onClose,
}: {
	scope: VaultScope;
	editKey: string | null;
	/** WP76-R3: a new value of your own over an operator default. */
	overriding?: boolean;
	onClose: () => void;
}) {
	const [name, setName] = useState(editKey ?? '');
	const [value, setValue] = useState('');
	const setMut = useSetScopedSecret();
	const canSave = name.trim().length > 0 && value.length > 0 && !setMut.isPending;

	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{overriding ? `Override: ${editKey}` : editKey ? `Replace ${editKey}` : 'Add a secret'}
					</DialogTitle>
					<DialogDescription>
						For {scopeLabel(scope)}.{' '}
						{overriding
							? 'Your value goes into your own store and is used instead of the operator default; the default on the host is unchanged.'
							: 'Encrypted on this computer. Once saved, it isn’t shown again.'}
					</DialogDescription>
				</DialogHeader>
				<div className="space-y-3">
					<div>
						<label className="text-xs font-medium" htmlFor="secret-key-input">
							Key
						</label>
						<Input
							id="secret-key-input"
							value={name}
							onChange={(e) => setName(e.target.value)}
							placeholder="MY_API_KEY"
							disabled={editKey !== null}
							className="font-mono"
						/>
					</div>
					<div>
						<label className="text-xs font-medium" htmlFor="secret-value-input">
							Value
						</label>
						<Input
							id="secret-value-input"
							value={value}
							onChange={(e) => setValue(e.target.value)}
							type="password"
							placeholder={editKey ? '(unchanged unless replaced)' : ''}
							className="font-mono"
						/>
					</div>
					{setMut.error && (
						<p role="alert" className="text-xs text-[var(--danger-text)]">
							{setMut.error.message}
						</p>
					)}
				</div>
				<DialogFooter>
					<Button variant="ghost" onClick={onClose}>
						Cancel
					</Button>
					<Button
						onClick={() =>
							setMut.mutate({ scope, key: name.trim(), value }, { onSuccess: onClose })
						}
						disabled={!canSave}
					>
						Save
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function scopeLabel(scope: VaultScope): string {
	if (scope.kind === 'workspace') return 'every project';
	return scope.id;
}

export const Route = createFileRoute('/settings/secrets')({
	component: SecretsPage,
});
