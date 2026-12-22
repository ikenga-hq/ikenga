// Settings › Profile and app lock: turning the lock on, when it locks, its
// code, and what to do when the code is forgotten.
//
// Every change goes through Rust (`commands/app_lock.rs`, or the server's
// `app_lock_*`), which checks it again and tells the other windows. The page
// says who the lock is for: someone walking up to the screen.

import { Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { Dialog, DialogContent } from '@/components/ui/dialog';
import { PanelButton } from '@/components/ui/panel-button';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/components/ui/utils';
import { copyText } from '@/lib/clipboard';
import {
	type AppLockStatus,
	appLockClearSecret,
	appLockConfigure,
	appLockLock,
	appLockSetSecret,
} from '@/lib/tauri-cmd';
import { isBrowserHost, openExternalUrl } from '@/lib/transport';
import {
	errorText,
	SettingsCard,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';

import {
	forgottenSteps,
	lockSummary,
	MAX_IDLE_MINUTES,
	MIN_IDLE_MINUTES,
	parseIdleMinutes,
	refusedLine,
	secretProblem,
} from './app-lock-model';
import { startAppLockSync, useAppLockStore } from './app-lock-store';
import {
	DIALOG,
	DIALOG_BODY,
	DialogFoot,
	DialogHead,
	FIELD,
	FIELD_ERROR,
	HINT,
	LABEL,
	LINK_BUTTON,
	Note,
	serverName,
} from './parts';

export const FORGOTTEN_GUIDE =
	'https://github.com/ikenga-hq/ikenga/blob/main/docs/forgotten-app-lock.md';

const openGuide = () => void openExternalUrl(FORGOTTEN_GUIDE).catch(() => {});

export function AppLockBlock() {
	useEffect(() => startAppLockSync(), []);
	const status = useAppLockStore((s) => s.status);
	const [asked, setAsked] = useState(false);
	useEffect(() => {
		let live = true;
		void useAppLockStore
			.getState()
			.refresh()
			.finally(() => live && setAsked(true));
		return () => {
			live = false;
		};
	}, []);
	if (status) return <AppLockRows status={status} />;
	return (
		<SettingsCard title="App lock" anchor="app-lock">
			{asked ? (
				<SettingsRow
					label="App lock isn’t available here"
					desc="Ikenga couldn’t read whether it’s on. Open this page in the desktop app, or try again later."
				/>
			) : (
				<SettingsLoading label="Reading app lock…" />
			)}
		</SettingsCard>
	);
}

type Open = 'on' | 'change' | 'remove' | null;

function AppLockRows({ status }: { status: AppLockStatus }) {
	const setStatus = useAppLockStore((s) => s.setStatus);
	const [error, setError] = useState<{ row: 'lock' | 'away'; words: string } | null>(null);
	const [minutes, setMinutes] = useState(String(status.idleMinutes));
	const [open, setOpen] = useState<Open>(null);
	const [copied, setCopied] = useState(false);
	const ids = { minutes: useId(), away: useId() };
	const on = status.secretSet;

	// Follow a change made in another window.
	useEffect(() => setMinutes(String(status.idleMinutes)), [status.idleMinutes]);

	const configure = async (next: { idleEnabled?: boolean; idleMinutes?: number }) => {
		setError(null);
		try {
			setStatus(
				await appLockConfigure({
					idleEnabled: next.idleEnabled ?? status.idleEnabled,
					idleMinutes: next.idleMinutes ?? status.idleMinutes,
					method: status.method,
				})
			);
		} catch (e) {
			setMinutes(String(status.idleMinutes));
			setError({ row: 'away', words: `This wasn’t changed. ${errorText(e)}` });
		}
	};
	const commitMinutes = () => {
		const n = parseIdleMinutes(minutes);
		if (n === null) {
			setMinutes(String(status.idleMinutes));
			setError({
				row: 'away',
				words: `Give whole minutes, from ${MIN_IDLE_MINUTES} to ${MAX_IDLE_MINUTES}. It’s still ${status.idleMinutes}.`,
			});
		} else if (n !== status.idleMinutes) void configure({ idleMinutes: n });
	};
	const lockNow = async () => {
		setError(null);
		try {
			setStatus(await appLockLock());
		} catch (e) {
			setError({ row: 'lock', words: `It isn’t locked. ${errorText(e)}` });
		}
	};
	const problem = (row: 'lock' | 'away') =>
		error?.row === row && (
			<span role="alert" className={`${FIELD_ERROR} block pt-1`}>
				{error.words}
			</span>
		);

	return (
		<>
			<SettingsCard title="App lock" anchor="app-lock">
				<SettingsRow
					label="Lock Ikenga"
					desc={
						<>
							{lockSummary(status)}
							{problem('lock')}
						</>
					}
				>
					<div className="flex items-center gap-3">
						<State tone={on ? 'live' : 'quiet'}>{on ? 'On' : 'Off'}</State>
						{on ? (
							<PanelButton kind="outline" onClick={() => void lockNow()}>
								Lock now
							</PanelButton>
						) : (
							<PanelButton kind="primary" onClick={() => setOpen('on')}>
								Turn on…
							</PanelButton>
						)}
					</div>
				</SettingsRow>
				{on && (
					<>
						<SettingsRow
							label={<span id={ids.away}>Lock when you’re away</span>}
							desc={
								<>
									After this many minutes without a key press or a click.
									{!isBrowserHost() &&
										' Typing in a website that a package opens doesn’t count, so it can lock while you work there.'}
									{problem('away')}
								</>
							}
						>
							<div className="flex items-center gap-2.5">
								<input
									id={ids.minutes}
									type="text"
									inputMode="numeric"
									value={minutes}
									disabled={!status.idleEnabled}
									onChange={(e) => setMinutes(e.target.value)}
									onBlur={commitMinutes}
									onKeyDown={(e) => {
										if (e.key === 'Enter') {
											e.preventDefault();
											commitMinutes();
										} else if (e.key === 'Escape') setMinutes(String(status.idleMinutes));
									}}
									className={cn(FIELD, 'w-16 text-right')}
								/>
								<label htmlFor={ids.minutes} className="text-[13px] text-muted-foreground">
									minutes
								</label>
								<Switch
									checked={status.idleEnabled}
									aria-labelledby={ids.away}
									onCheckedChange={(v) => void configure({ idleEnabled: v })}
								/>
							</div>
						</SettingsRow>
						<SettingsRow
							label="Code"
							desc="A PIN or a passphrase, 4 characters or more. You need the current one to change or remove it."
						>
							<div className="flex items-center gap-2">
								<PanelButton kind="quiet" onClick={() => setOpen('remove')}>
									Remove
								</PanelButton>
								<PanelButton kind="outline" onClick={() => setOpen('change')}>
									Change
								</PanelButton>
							</div>
						</SettingsRow>
					</>
				)}
				<SettingsRow
					anchor="app-lock-forgotten"
					label="If you forget the code"
					desc={
						<>
							{isBrowserHost()
								? `The person who runs ${serverName()} can take the lock off. They need to delete a file there and restart the server.`
								: 'Quit Ikenga, delete this file and open Ikenga again. Your work isn’t touched.'}
							{status.configPath && (
								<span className="block font-mono text-foreground">{status.configPath}</span>
							)}
						</>
					}
				>
					<div className="flex items-center gap-2">
						<PanelButton kind="quiet" onClick={openGuide}>
							Read the guide
						</PanelButton>
						{status.configPath && (
							<PanelButton
								kind="outline"
								onClick={async () => setCopied(await copyText(status.configPath ?? ''))}
							>
								{copied ? 'Copied' : 'Copy path'}
							</PanelButton>
						)}
					</div>
				</SettingsRow>
			</SettingsCard>
			<Note
				tone="info"
				title="The lock hides your screen. It isn’t a safe"
				action={
					<Link to="/settings/secrets" className={LINK_BUTTON}>
						Open Secrets
					</Link>
				}
			>
				<WhoItIsFor />
			</Note>
			{(open === 'on' || open === 'change') && (
				<CodeDialog
					status={status}
					change={open === 'change'}
					onClose={() => setOpen(null)}
					onStatus={setStatus}
				/>
			)}
			{open === 'remove' && <RemoveDialog onClose={() => setOpen(null)} onStatus={setStatus} />}
		</>
	);
}

function WhoItIsFor() {
	return isBrowserHost() ? (
		<>
			It’s for someone who walks up to a screen where you’re signed in. While it’s locked, your
			account here is locked in every browser and on every device. The person who runs{' '}
			{serverName()} can remove it, and your files there aren’t encrypted. Your secrets have their
			own lock.
		</>
	) : (
		<>
			It’s for someone who walks up to this computer while you’re away. It doesn’t stop other people
			who can sign in to this computer, or programs that run on it. Your files aren’t encrypted, and
			a paired phone keeps working. Notifications still show their text while Ikenga is locked. Your
			secrets have their own lock.
		</>
	);
}

/** "Wrong PIN. Two attempts left…": a string is all a refused change gives. */
function changeRefused(e: unknown): string {
	const words = errorText(e);
	const wait = /^Wrong PIN\. Wait (.+) before/.exec(words);
	if (wait) return `That’s not your current code. Wait ${wait[1]} before you try again.`;
	const left = /^Wrong PIN\. (One|Two) attempts? left/.exec(words);
	return left
		? refusedLine(
				null,
				{ attemptsLeft: left[1] === 'One' ? 1 : 2, retryInMs: null },
				'That’s not your current code.'
			)
		: words;
}

function CodeField({
	label,
	value,
	onChange,
	hint,
	error,
	current,
	inputRef,
}: {
	label: string;
	value: string;
	onChange: (v: string) => void;
	hint?: string;
	error?: string | null;
	/** It is the code in use now, not a new one. */
	current?: boolean;
	inputRef?: React.Ref<HTMLInputElement>;
}) {
	const id = useId();
	const words = error ?? hint;
	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={id} className={LABEL}>
				{label}
			</label>
			<input
				ref={inputRef}
				id={id}
				type="password"
				autoComplete={current ? 'current-password' : 'new-password'}
				spellCheck={false}
				value={value}
				onChange={(e) => onChange(e.target.value)}
				aria-invalid={Boolean(error)}
				aria-describedby={words ? `${id}-words` : undefined}
				className={cn(FIELD, error && 'border-[var(--danger-mark)]')}
			/>
			{words && (
				<p
					id={`${id}-words`}
					role={error ? 'alert' : undefined}
					className={error ? FIELD_ERROR : HINT}
				>
					{words}
				</p>
			)}
		</div>
	);
}

/** Turning the lock on, or changing its code. */
function CodeDialog({
	status,
	change,
	onClose,
	onStatus,
}: {
	status: AppLockStatus;
	change: boolean;
	onClose: () => void;
	onStatus: (s: AppLockStatus) => void;
}) {
	const [current, setCurrent] = useState('');
	const [next, setNext] = useState('');
	const [again, setAgain] = useState('');
	const [wrong, setWrong] = useState<{ on: 'current' | 'next' | 'again'; words: string } | null>(
		null
	);
	const [busy, setBusy] = useState(false);
	const [copied, setCopied] = useState(false);
	const refs = {
		current: useRef<HTMLInputElement>(null),
		next: useRef<HTMLInputElement>(null),
		again: useRef<HTMLInputElement>(null),
	};
	const refuse = (on: 'current' | 'next' | 'again', words: string) => {
		setWrong({ on, words });
		refs[on].current?.focus();
	};
	const on = (field: 'current' | 'next' | 'again') => (wrong?.on === field ? wrong.words : null);

	const save = async () => {
		if (busy) return;
		if (change && !current) return refuse('current', 'Type the code you use now.');
		const problem = secretProblem(next);
		if (problem) return refuse('next', problem);
		if (next !== again) return refuse('again', 'These don’t match. Type the same code twice.');
		setBusy(true);
		setWrong(null);
		try {
			onStatus(await appLockSetSecret(next, change ? current : null));
			onClose();
		} catch (e) {
			setBusy(false);
			if (change) {
				setCurrent('');
				refuse('current', changeRefused(e));
			} else refuse('next', `The lock isn’t on. ${errorText(e)}`);
		}
	};
	const copySteps = async () => {
		const steps = forgottenSteps(
			{
				host: isBrowserHost() ? serverName() : status.host,
				path: status.configPath,
				server: isBrowserHost(),
			},
			FORGOTTEN_GUIDE
		);
		setCopied(await copyText(steps));
	};

	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent
				data-state={change ? 'app-lock-change' : 'app-lock-on'}
				aria-describedby={undefined}
				className={DIALOG}
			>
				<DialogHead title={change ? 'Change the code' : 'Turn on app lock'} />
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						void save();
					}}
				>
					<div className={DIALOG_BODY}>
						{change && (
							<CodeField
								label="Current code"
								current
								inputRef={refs.current}
								value={current}
								onChange={setCurrent}
								error={on('current')}
							/>
						)}
						<CodeField
							label={change ? 'New PIN or passphrase' : 'PIN or passphrase'}
							inputRef={refs.next}
							value={next}
							onChange={setNext}
							hint="4 characters or more."
							error={on('next')}
						/>
						<CodeField
							label="Type it again"
							inputRef={refs.again}
							value={again}
							onChange={setAgain}
							error={on('again')}
						/>
						<div className="flex flex-wrap items-center gap-3">
							<p className="m-0 min-w-0 flex-1 basis-56 text-muted-foreground">
								Ikenga can’t send you this code, and the lock screen won’t say how to remove it.
								Keep the steps somewhere else.
							</p>
							<PanelButton kind="outline" onClick={() => void copySteps()}>
								{copied ? 'Steps copied' : 'Copy the steps'}
							</PanelButton>
						</div>
						<p role="status" className="sr-only">
							{copied ? 'The steps are copied. Paste them somewhere outside Ikenga.' : ''}
						</p>
					</div>
					<DialogFoot>
						<PanelButton kind="quiet" disabled={busy} onClick={onClose}>
							Cancel
						</PanelButton>
						<PanelButton kind="primary" type="submit" aria-disabled={busy}>
							{busy ? 'Saving…' : change ? 'Change code' : 'Turn on'}
						</PanelButton>
					</DialogFoot>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function RemoveDialog({
	onClose,
	onStatus,
}: {
	onClose: () => void;
	onStatus: (s: AppLockStatus) => void;
}) {
	const [current, setCurrent] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const ref = useRef<HTMLInputElement>(null);
	const remove = async () => {
		if (busy) return;
		if (!current) {
			setError('Type the code you use now.');
			return ref.current?.focus();
		}
		setBusy(true);
		setError(null);
		try {
			onStatus(await appLockClearSecret(current));
			onClose();
		} catch (e) {
			setBusy(false);
			setCurrent('');
			setError(`${changeRefused(e)} The lock is still on.`);
			ref.current?.focus();
		}
	};
	let who: ReactNode = 'Anyone at this computer can then open Ikenga and see your work.';
	if (isBrowserHost()) who = 'Anyone at a screen where you’re signed in can then see your work.';
	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent data-state="app-lock-remove" className={DIALOG}>
				<DialogHead title="Remove the code and turn off app lock?">
					{who} Locking when you’re away turns off too.
				</DialogHead>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						void remove();
					}}
				>
					<div className={DIALOG_BODY}>
						<CodeField
							label="Current code"
							current
							inputRef={ref}
							value={current}
							onChange={setCurrent}
							error={error}
						/>
					</div>
					<DialogFoot>
						<PanelButton kind="outline" disabled={busy} onClick={onClose}>
							Keep the lock
						</PanelButton>
						<PanelButton kind="danger" type="submit" aria-disabled={busy}>
							{busy ? 'Removing…' : 'Turn off'}
						</PanelButton>
					</DialogFoot>
				</form>
			</DialogContent>
		</Dialog>
	);
}
