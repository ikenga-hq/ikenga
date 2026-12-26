// Restore from a backup: which one, its passphrase, what comes back, what is replaced,
// and the restart that finishes it. All over `backup_import`: a dry run says what would
// happen, and nothing is touched until the last button.
//
// A backup may be from another computer or from someone else, so whatever it changes in the
// settings, and whatever it allows, is listed before anyone agrees to it.

import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, FileArchive, Loader2 } from 'lucide-react';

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
import { Switch } from '@/components/ui/switch';
import { cn } from '@/components/ui/utils';
import { ErrorState } from '@/components/states';
import { usePkgsDerived } from '@/lib/pkgs/use-derived';
import {
	backupImport,
	backupList,
	secretsIndexNames,
	type BackupSummary,
	type ImportPreview,
	type ImportResult,
	type SettingsChange,
	type SettingsPreview,
} from '@/lib/tauri-cmd';
import { open as openFileDialog } from '@/lib/transport/dialog-shim';
import { personOnly } from '@/lib/person-only';
import { restart } from '@/lib/quit/quit';
import { errorText } from '@/shell/settings/section';
import { backupDate, formatBytes, isSafetyCopy } from './words';
import { Commands, partsOf, ShortcutChanges, StaysOut } from './restore-actions';
import { changeWords, isLessCareful, settingName } from './settings-words';

const STEP_LABELS = [
	'Choose a backup',
	'Passphrase',
	'What comes back',
	'What is replaced',
	'Restore',
	'Done',
] as const;

type Step = 0 | 1 | 2 | 3 | 4 | 5;

export interface RestoreWizardProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Fires once the restore is staged (before any restart) — e.g. so the
	 *  caller can refresh its local-backups list. Not "restore applied": the
	 *  staged bundle only takes effect on next launch. */
	onStaged?: (result: ImportResult) => void;
}

export function RestoreWizard({ open, onOpenChange, onStaged }: RestoreWizardProps) {
	const [step, setStep] = useState<Step>(0);
	const [srcPath, setSrcPath] = useState<string | null>(null);
	const [preview, setPreview] = useState<ImportPreview | null>(null);
	const [passphrase, setPassphrase] = useState('');
	const [skipSecrets, setSkipSecrets] = useState(false);
	// Whether what lies in the backup's home folder moves to the one here, and whether the
	// settings come back.
	const [moveHome, setMoveHome] = useState(true);
	const [bringSettings, setBringSettings] = useState(true);
	const [bringShortcuts, setBringShortcuts] = useState(true);
	// Never ticked by itself: these run something.
	const [bringCommands, setBringCommands] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [result, setResult] = useState<ImportResult | null>(null);
	// The preview asked for last: an answer to an earlier question is no use.
	const asked = useRef(0);
	const shown = useRef<string | undefined>(undefined);

	const backups = useQuery({
		queryKey: ['settings', 'backup', 'list'],
		queryFn: () => backupList(),
		enabled: open && step === 0,
	});

	const currentSecrets = useQuery({
		queryKey: ['settings', 'backup', 'secrets-index'],
		queryFn: () => secretsIndexNames(),
		enabled: open && step === 3,
	});

	const pkgs = usePkgsDerived();

	// Reset on close so reopening always starts clean.
	useEffect(() => {
		if (open) return;
		asked.current++;
		shown.current = undefined;
		setStep(0);
		setSrcPath(null);
		setPreview(null);
		setPassphrase('');
		setSkipSecrets(false);
		setMoveHome(true);
		setBringSettings(true);
		setBringShortcuts(true);
		setBringCommands(false);
		setBusy(false);
		setError(null);
		setResult(null);
	}, [open]);

	async function look(path: string, move: boolean): Promise<ImportPreview | null> {
		const mine = ++asked.current;
		setBusy(true);
		setError(null);
		try {
			const res = (await backupImport(path, { dryRun: true, moveHome: move })) as ImportPreview;
			if (mine !== asked.current) return null;
			// Agreed to is what was shown, not what is shown now.
			if (res.actions?.seen !== shown.current) setBringCommands(false);
			shown.current = res.actions?.seen;
			setPreview(res);
			return res;
		} catch (e) {
			if (mine === asked.current) setError(errorText(e));
			return null;
		} finally {
			if (mine === asked.current) setBusy(false);
		}
	}

	async function loadPreview(path: string) {
		const res = await look(path, true);
		if (!res) return;
		setSrcPath(path);
		setMoveHome(true);
		setBringShortcuts(true);
		// An older backup's settings are a guess, so they are offered, not taken.
		setBringSettings(res.settings?.source === 'file' && !res.settings.problem);
		setStep(res.manifest.has_secrets ? 1 : 2);
	}

	async function changeMove(move: boolean) {
		if (!srcPath) return;
		setMoveHome(move);
		// What is said about the settings depends on it. Not known: as it was.
		if (!(await look(srcPath, move))) setMoveHome(!move);
	}

	async function pickFile() {
		setError(null);
		const picked = await openFileDialog({
			multiple: false,
			filters: [{ name: 'Ikenga backup', extensions: ['ikbak'] }],
		});
		if (!picked || typeof picked !== 'string') return;
		void loadPreview(picked);
	}

	function continuePassphrase() {
		if (passphrase && passphrase.length < 4) {
			setError('That passphrase is too short to be the one.');
			return;
		}
		setSkipSecrets(passphrase.length === 0);
		setError(null);
		setStep(2);
	}

	function skipSecretsStep() {
		setPassphrase('');
		setSkipSecrets(true);
		setError(null);
		setStep(2);
	}

	function confirmRestore() {
		if (!srcPath) return;
		const parts = partsOf(preview?.actions ?? null);
		setStep(4);
		setError(null);
		backupImport(srcPath, {
			dryRun: false,
			passphrase: skipSecrets ? undefined : passphrase || undefined,
			// Without a home folder in it there is nothing to go by.
			moveHome: preview?.manifest.home_dir ? moveHome : undefined,
			restoreSettings: bringSettings,
			restoreShortcuts: parts.shortcuts && bringShortcuts,
			restoreCommands: parts.commands && bringCommands,
			seen: preview?.actions?.seen,
		})
			.then((res) => {
				const r = res as ImportResult;
				setResult(r);
				onStaged?.(r);
				setStep(5);
			})
			.catch(async (e) => {
				// It may have failed because something is no longer as it was shown.
				const before = shown.current;
				const again = await look(srcPath, moveHome);
				setStep(again && again.actions?.seen !== before ? 2 : 3);
				setError(errorText(e));
			});
	}

	const schemaBlocked = preview?.schema_action.kind === 'newer_than_app';
	return (
		<Dialog
			open={open}
			// While it is being made ready nobody could tell how it ended.
			onOpenChange={(next) => step !== 4 && onOpenChange(next)}
		>
			<DialogContent className="max-w-xl">
				<DialogHeader>
					<DialogTitle>Restore from a backup</DialogTitle>
					<DialogDescription>
						Step {step + 1} of {STEP_LABELS.length}: {STEP_LABELS[step]}
					</DialogDescription>
				</DialogHeader>

				<WizardStepper step={step} />

				<div className="-mr-3 max-h-[55vh] min-h-[220px] overflow-y-auto pr-3 text-[13px]">
					{error && step !== 4 && (
						<ErrorState
							data-state="restore-wizard-error"
							heading="That didn’t work. Nothing was changed."
							body={error}
							fill={false}
							className="mb-3 min-h-0 p-3"
						/>
					)}

					{step === 0 && (
						<div data-state="backup-restore-pick" className="space-y-3">
							<p className="text-muted-foreground">
								Restore only a backup that you made or trust. It can change what Ikenga allows and
								starts.
							</p>
							{backups.isLoading ? (
								<p className="text-xs text-muted-foreground">Reading your backups…</p>
							) : (
								(backups.data ?? []).map((b: BackupSummary) => (
									<BackupPickRow
										key={b.path}
										b={b}
										busy={busy}
										onPick={() => void loadPreview(b.path)}
									/>
								))
							)}
							<Button
								variant="outline"
								className="h-11"
								disabled={busy}
								onClick={() => void pickFile()}
							>
								<FileArchive className="mr-2 h-4 w-4" />
								Choose a file…
							</Button>
						</div>
					)}

					{step === 1 && preview && (
						<div data-state="backup-restore-passphrase" className="space-y-3">
							<div className="space-y-1">
								<label htmlFor="restore-pass">Its secrets are locked with a passphrase</label>
								<Input
									id="restore-pass"
									type="password"
									autoFocus
									value={passphrase}
									onChange={(e) => setPassphrase(e.target.value)}
									onKeyDown={(e) => e.key === 'Enter' && continuePassphrase()}
									autoComplete="off"
								/>
							</div>
							<p className="text-xs text-muted-foreground">
								Without it everything else can still be restored. You would type the secrets in
								again, in Settings, Secrets.
							</p>
						</div>
					)}

					{step === 2 && preview && (
						<WhatComesBack
							preview={preview}
							skipSecrets={skipSecrets}
							busy={busy}
							moveHome={moveHome}
							onMoveHome={(on) => void changeMove(on)}
							bringSettings={bringSettings}
							onBringSettings={setBringSettings}
							bringShortcuts={bringShortcuts}
							onBringShortcuts={setBringShortcuts}
							bringCommands={bringCommands}
							onBringCommands={setBringCommands}
						/>
					)}

					{step === 3 && preview && (
						<StepWhatIsReplaced
							preview={preview}
							skipSecrets={skipSecrets}
							bringSettings={bringSettings}
							bringShortcuts={bringShortcuts}
							bringCommands={bringCommands}
							currentSecretNames={currentSecrets.data ?? []}
							currentPkgCount={pkgs.installed.length}
							removedPkgCount={
								pkgs.installed.filter((row) => !preview.pkgs.some((p) => p.id === row.id)).length
							}
						/>
					)}

					{step === 4 && (
						<p
							role="status"
							data-state="backup-restore-progress"
							className="flex items-center gap-2 py-2 text-muted-foreground"
						>
							<Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
							Backing up what is here now, then getting the restore ready…
						</p>
					)}

					{step === 5 && result && (
						<div data-state="backup-restore-done" role="status" className="space-y-2">
							<p className="flex items-center gap-1.5 font-medium">
								<CheckCircle2 className="h-4 w-4 text-[var(--live)]" aria-hidden />
								{result.requires_restart
									? 'Ready. It comes back when Ikenga starts again.'
									: 'Restored.'}
							</p>
							<p className="text-muted-foreground">
								{result.requires_restart &&
									'Until then nothing has changed. What you do before the restart isn’t kept. '}
								{result.secrets_staged ? 'Your secrets come back too.' : 'No secrets come back.'}
							</p>
							{result.safety_copy && (
								<p className="text-muted-foreground [overflow-wrap:anywhere]">
									What is here now is in your backups, without its secrets: {result.safety_copy}
								</p>
							)}
							{result.settings_restored && result.settings_aside && (
								<p className="text-muted-foreground [overflow-wrap:anywhere]">
									Your settings of today are kept as {result.settings_aside}
								</p>
							)}
							{(result.actions_aside ?? []).length > 0 && (
								<p className="text-muted-foreground [overflow-wrap:anywhere]">
									Your shortcuts and actions of today are kept as{' '}
									{result.actions_aside?.join(' and ')}
								</p>
							)}
						</div>
					)}
				</div>

				<DialogFooter className="flex-row items-center justify-between sm:justify-between">
					<div>
						{step > 0 && step < 4 && (
							<Button
								variant="ghost"
								className="h-11"
								onClick={() =>
									setStep(
										(s) =>
											(s === 2 && !preview?.manifest.has_secrets ? 0 : Math.max(0, s - 1)) as Step
									)
								}
							>
								Back
							</Button>
						)}
					</div>
					<div className="flex items-center gap-2">
						{step === 1 && (
							<Button variant="outline" className="h-11" onClick={skipSecretsStep}>
								Leave the secrets out
							</Button>
						)}
						{step === 1 && (
							<Button className="h-11" onClick={continuePassphrase}>
								Continue
							</Button>
						)}
						{step === 2 && (
							<Button className="h-11" disabled={schemaBlocked || busy} onClick={() => setStep(3)}>
								Continue
							</Button>
						)}
						{step === 3 && (
							<Button
								variant="destructive"
								className="h-11"
								{...personOnly}
								onClick={confirmRestore}
							>
								Restore and replace
							</Button>
						)}
						{step === 5 && (
							<>
								<Button variant="outline" className="h-11" onClick={() => onOpenChange(false)}>
									Later
								</Button>
								<Button className="h-11" {...personOnly} onClick={() => void restart()}>
									Restart to finish
								</Button>
							</>
						)}
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function WizardStepper({ step }: { step: Step }) {
	return (
		<ol className="flex items-center gap-1.5 py-1" aria-label="Restore steps">
			{STEP_LABELS.map((label, i) => (
				<li key={label} className="flex min-w-0 flex-1 items-center gap-1.5">
					<span
						className={cn(
							'flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[10px]',
							i < step
								? 'bg-primary text-primary-foreground'
								: i === step
									? 'border-2 border-primary text-primary'
									: 'border border-border text-muted-foreground'
						)}
						aria-current={i === step ? 'step' : undefined}
					>
						{i + 1}
					</span>
					{i < STEP_LABELS.length - 1 && (
						<span
							className="h-px flex-1"
							style={{ background: i < step ? 'var(--primary)' : 'var(--border-soft)' }}
							aria-hidden="true"
						/>
					)}
				</li>
			))}
		</ol>
	);
}

function BackupPickRow({
	b,
	busy,
	onPick,
}: {
	b: BackupSummary;
	busy: boolean;
	onPick: () => void;
}) {
	const date = backupDate(b.created_at) ?? basename(b.path);
	return (
		<div className="flex items-center justify-between gap-3 rounded-md border border-border p-2.5">
			<div className="min-w-0">
				<div className="[overflow-wrap:anywhere]">
					{date}
					{isSafetyCopy(b.path) && ', made before a restore'}
				</div>
				<div className="text-xs text-muted-foreground">
					{formatBytes(b.size_bytes)}, {b.has_secrets ? 'with secrets' : 'no secrets'}
				</div>
			</div>
			<Button
				size="sm"
				variant="outline"
				className="h-11 shrink-0"
				aria-label={`Use the backup of ${date}`}
				disabled={busy}
				onClick={onPick}
			>
				Use this one
			</Button>
		</div>
	);
}

function WhatComesBack({
	preview,
	skipSecrets,
	busy,
	moveHome,
	onMoveHome,
	bringSettings,
	onBringSettings,
	bringShortcuts,
	onBringShortcuts,
	bringCommands,
	onBringCommands,
}: {
	preview: ImportPreview;
	skipSecrets: boolean;
	busy: boolean;
	moveHome: boolean;
	onMoveHome: (on: boolean) => void;
	bringSettings: boolean;
	onBringSettings: (on: boolean) => void;
	bringShortcuts: boolean;
	onBringShortcuts: (on: boolean) => void;
	bringCommands: boolean;
	onBringCommands: (on: boolean) => void;
}) {
	const { manifest, settings, actions, allows } = preview;
	const parts = partsOf(actions);
	const host = manifest.hostname === 'unknown' ? '' : ` on ${manifest.hostname}`;
	const about = (
		<p className="text-muted-foreground">
			Made {backupDate(manifest.created_at) ?? 'at an unknown time'}
			{host}, {formatBytes(preview.size_bytes)}, {preview.pkgs.length} packages,{' '}
			{!manifest.has_secrets ? 'no secrets' : skipSecrets ? 'secrets left out' : 'with secrets'}.
		</p>
	);
	if (preview.schema_action.kind === 'newer_than_app') {
		return (
			<div data-state="backup-restore-schema-check" className="space-y-3">
				{about}
				<p role="alert" className="flex items-start gap-1.5 text-[var(--danger-text)]">
					<AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
					This backup is from a newer Ikenga. Update this one first.
				</p>
			</div>
		);
	}
	const outside = [...new Set(manifest.path_warnings.map((w) => w.value))];
	const packages = allows.flatMap((a) => (a.kind === 'package' ? [a.id] : []));
	const answers = allows.some((a) => a.kind === 'answers');
	return (
		<div data-state="backup-restore-comes-back" className="space-y-4" aria-busy={busy}>
			{about}
			{manifest.home_dir === null && (
				<p className="text-muted-foreground">
					It doesn’t say which home folder it was made in, so its folders stay as they are written
					there.
				</p>
			)}
			{preview.other_home && (
				<Part
					title="Use your home folder here"
					checked={moveHome}
					disabled={busy}
					onChange={onMoveHome}
				>
					<p>
						It was made in <Path>{manifest.home_dir}</Path>. Projects, recent files and whatever
						else lies in there will point to <Path>{preview.to_home}</Path>.
					</p>
					{outside.length > 0 && (
						<details>
							<summary className="cursor-pointer">
								{outside.length === 1
									? 'One folder or file lies'
									: `${outside.length} folders and files lie`}{' '}
								outside it and may not be here
							</summary>
							<ul className="mt-1 space-y-0.5">
								{outside.slice(0, 50).map((path) => (
									<li key={path}>
										<Path>{path}</Path>
									</li>
								))}
								{outside.length > 50 && <li>and {outside.length - 50} more</li>}
							</ul>
						</details>
					)}
				</Part>
			)}
			{settings?.problem ? (
				<p className="text-muted-foreground [overflow-wrap:anywhere]">
					Its settings can’t be read, so yours stay as they are. ({settings.problem})
				</p>
			) : settings ? (
				<Settings settings={settings} on={bringSettings} busy={busy} onChange={onBringSettings} />
			) : (
				<p className="text-muted-foreground">It has no settings in it. Yours stay as they are.</p>
			)}
			{actions && parts.shortcuts && (
				<Part
					title="Bring back your shortcuts"
					checked={bringShortcuts}
					disabled={busy}
					onChange={onBringShortcuts}
				>
					<ShortcutChanges actions={actions} />
				</Part>
			)}
			{actions && parts.commands && (
				<Part
					title="Bring back actions that run something"
					checked={bringCommands}
					disabled={busy}
					onChange={onBringCommands}
				>
					<Commands actions={actions} on={bringCommands} shortcuts={bringShortcuts} />
				</Part>
			)}
			{actions && <StaysOut actions={actions} />}
			{actions &&
				!parts.shortcuts &&
				!parts.commands &&
				actions.problems.length + actions.too_long.length === 0 && (
					<p className="text-muted-foreground">Its shortcuts and actions are the same as yours.</p>
				)}
			{(answers || packages.length > 0) && (
				<section className="space-y-1" data-part="allows">
					<h3 className="font-medium">Allowed in the backup and not here</h3>
					<ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
						{answers && <li>Requests of agents can be answered from Ikenga.</li>}
						{packages.length > 0 && (
							<li className="[overflow-wrap:anywhere]">
								What these packages may do: {packages.join(', ')}
							</li>
						)}
					</ul>
				</section>
			)}
		</div>
	);
}

function Settings({
	settings,
	on,
	busy,
	onChange,
}: {
	settings: SettingsPreview;
	on: boolean;
	busy: boolean;
	onChange: (on: boolean) => void;
}) {
	const careful = settings.changes.filter(isLessCareful);
	const rest = settings.changes.filter((c) => !isLessCareful(c));
	return (
		<Part title="Bring back the settings" checked={on} disabled={busy} onChange={onChange}>
			{settings.source === 'older' && (
				<p>
					This backup is from before settings were part of it. These are what its database
					remembers; some may belong to a project.
				</p>
			)}
			{settings.changes.length === 0 ? (
				<p>They are the same as yours.</p>
			) : (
				<>
					{careful.length > 0 && (
						<Changes title="Ikenga is less careful with these" changes={careful} />
					)}
					{rest.length > 0 && (
						<Changes title={careful.length > 0 ? 'The others' : 'What changes'} changes={rest} />
					)}
				</>
			)}
			{settings.kept.length > 0 && (
				<div>
					<h4 className="text-foreground">Not on this computer, so your choice stays</h4>
					<ul className="list-disc pl-4 [overflow-wrap:anywhere]">
						{settings.kept.map((k) => (
							<li key={`${k.field} ${k.what}`}>
								{settingName(k.field)}: {k.what}
							</li>
						))}
					</ul>
				</div>
			)}
		</Part>
	);
}

function Changes({ title, changes }: { title: string; changes: SettingsChange[] }) {
	return (
		<div>
			<h4 className="text-foreground">{title}</h4>
			<ul className="list-disc pl-4 [overflow-wrap:anywhere]">
				{changes.map((c) => (
					<li key={c.field}>
						{settingName(c.field)}: {changeWords(c)}
					</li>
				))}
			</ul>
		</div>
	);
}

/** Something to bring back or not, and what that means. */
function Part({
	title,
	checked,
	disabled,
	onChange,
	children,
}: {
	title: string;
	checked: boolean;
	disabled: boolean;
	onChange: (on: boolean) => void;
	children: ReactNode;
}) {
	const id = useId();
	return (
		<section className="space-y-1.5" aria-labelledby={id}>
			<div className="flex items-center justify-between gap-4">
				<h3 id={id} className="font-medium">
					{title}
				</h3>
				<Switch
					aria-labelledby={id}
					checked={checked}
					disabled={disabled}
					onCheckedChange={onChange}
				/>
			</div>
			<div className="space-y-1.5 pr-12 text-xs leading-relaxed text-muted-foreground">
				{children}
			</div>
		</section>
	);
}

function Path({ children }: { children: ReactNode }) {
	return <span className="font-mono text-foreground [overflow-wrap:anywhere]">{children}</span>;
}

function StepWhatIsReplaced({
	preview,
	skipSecrets,
	bringSettings,
	bringShortcuts,
	bringCommands,
	currentSecretNames,
	currentPkgCount,
	removedPkgCount,
}: {
	preview: ImportPreview;
	skipSecrets: boolean;
	bringSettings: boolean;
	bringShortcuts: boolean;
	bringCommands: boolean;
	currentSecretNames: string[];
	currentPkgCount: number;
	removedPkgCount: number;
}) {
	const keys = `${currentSecretNames.length} ${currentSecretNames.length === 1 ? 'key' : 'keys'}`;
	const secrets = preview.manifest.has_secrets && !skipSecrets;
	const parts = partsOf(preview.actions);
	const shortcuts = parts.shortcuts && bringShortcuts;
	const commands = parts.commands && bringCommands;
	const own =
		shortcuts && commands
			? 'Your shortcuts and actions'
			: shortcuts
				? 'Your shortcuts'
				: 'Your actions';
	return (
		<div data-state="backup-restore-replaces" className="space-y-2.5">
			<ReplaceRow
				tone="bad"
				label="Replaced"
				body="Your projects’ list, conversations, work lists, open panes and recent files"
			/>
			<ReplaceRow
				tone="bad"
				label="Replaced"
				body={
					<>
						The list of packages: {preview.pkgs.length} in the backup, {currentPkgCount} here now
						{removedPkgCount > 0 && (
							<>
								. <b>{removedPkgCount}</b> of yours {removedPkgCount === 1 ? 'isn’t' : 'aren’t'} in
								the backup and will be gone from it
							</>
						)}
					</>
				}
			/>
			<ReplaceRow
				tone={bringSettings ? 'bad' : 'ok'}
				label={bringSettings ? 'Replaced' : 'Stays'}
				body={
					bringSettings
						? 'Your settings. The ones of today are kept in a file beside them'
						: 'Your settings'
				}
			/>
			<ReplaceRow
				tone={shortcuts || commands ? 'bad' : 'ok'}
				label={shortcuts || commands ? 'Mixed' : 'Stays'}
				body={
					shortcuts || commands
						? `${own}, with the backup’s. The ones only you have stay. Those of today are kept in a file beside them${commands ? '' : '. No action that runs something comes back'}`
						: 'Your shortcuts and actions'
				}
			/>
			<ReplaceRow
				tone={secrets ? 'bad' : 'ok'}
				label={secrets ? 'Mixed' : 'Stays'}
				body={
					secrets
						? `Your secrets, ${keys} now. One with the same name is replaced for good`
						: `Your secrets, ${keys}`
				}
			/>
			<ReplaceRow
				tone="ok"
				label="Stays"
				body="Every file and folder outside Ikenga: your projects, your artifacts, what Claude keeps"
			/>
			<p className="pt-1 text-xs text-muted-foreground">
				First, Ikenga makes a backup of what is here now. You find it with the others, so you can go
				back. Secrets aren’t in it.
			</p>
		</div>
	);
}

function ReplaceRow({ tone, label, body }: { tone: 'bad' | 'ok'; label: string; body: ReactNode }) {
	return (
		<div className="flex items-start gap-3">
			<span
				className="w-20 shrink-0 text-xs font-medium"
				style={{ color: tone === 'bad' ? 'var(--danger-text)' : 'var(--text-2, inherit)' }}
			>
				{label}
			</span>
			<span className="text-muted-foreground">{body}</span>
		</div>
	);
}

function basename(p: string): string {
	return p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);
}
