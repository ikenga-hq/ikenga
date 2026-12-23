// Your account on a server with accounts (G-ACCESS §2.2, G-98): who is signed
// in, changing the password, and signing this browser out. Only there: one
// computer has no accounts. Making and turning off accounts stays with the
// person who runs the server.

import { type FormEvent, useEffect, useState } from 'react';

import { Field, hostName, Problem } from '@/components/ui/outside-page';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { PanelButton } from '@/components/ui/panel-button';
import { copyText } from '@/lib/clipboard';
import {
	type AuthMe,
	currentPrincipal,
	fetchAuthMe,
	serverFailed,
	unreachable,
} from '@/lib/transport/t1-session';
import { SettingsCard, SettingsRow } from '@/shell/settings/section';

import { waitWords } from './app-lock-model';
import { ConfirmDialog, DIALOG, DIALOG_BODY, DialogFoot, DialogHead } from './parts';

/** P-24 / G-PRINCIPAL §6.2: the server's minimum. */
export const MIN_PASSWORD = 12;

export type PasswordResult =
	{ ok: true } | { ok: false; at: 'current' | 'next' | 'form'; message: string };

/** `POST /auth/password {current, new}` → 204 (the broker keeps this browser
 *  signed in on a fresh session id). */
export async function changePassword(current: string, next: string): Promise<PasswordResult> {
	let res: Response;
	try {
		res = await fetch('/auth/password', {
			method: 'POST',
			credentials: 'same-origin',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ current, new: next }),
		});
	} catch {
		return {
			ok: false,
			at: 'form',
			message: `${unreachable()} The password may have changed all the same: try the new one first when you sign in.`,
		};
	}
	if (res.ok) return { ok: true };
	const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
	if (res.status === 401) {
		// The same status says "wrong password" and "you're signed out".
		return body?.code === 'invalid_credentials'
			? { ok: false, at: 'current', message: 'That isn’t your current password.' }
			: { ok: false, at: 'form', message: 'You’re signed out, so nothing was changed.' };
	}
	if (res.status === 429) {
		const secs = Number(res.headers.get('Retry-After'));
		return {
			ok: false,
			at: 'current',
			message: `Too many tries. Try again ${secs > 0 ? `in ${waitWords(secs * 1000)}` : 'later'}.`,
		};
	}
	if (res.status === 400) {
		return {
			ok: false,
			at: 'next',
			message:
				body?.code === 'password_too_long'
					? 'Use a shorter password.'
					: `Use ${MIN_PASSWORD} characters or more.`,
		};
	}
	return { ok: false, at: 'form', message: serverFailed(res.status) };
}

/** `POST /auth/logout`, then back to the sign-in page. Why it wasn't done, or
 *  `null`. */
export async function signOut(): Promise<string | null> {
	let res: Response;
	try {
		res = await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
	} catch {
		return `Couldn’t confirm it: ${unreachable()} This browser may still be signed in.`;
	}
	if (!res.ok && res.status !== 401) {
		return `This browser is still signed in. ${serverFailed(res.status)}`;
	}
	try {
		sessionStorage.removeItem('ikenga_share');
	} catch {
		// Nothing to clear.
	}
	if (typeof window !== 'undefined') window.location.assign('/');
	return null;
}

export function AccountBlock() {
	const [me, setMe] = useState<AuthMe | null>(() => currentPrincipal());
	const [copied, setCopied] = useState(false);
	const [signingOut, setSigningOut] = useState(false);
	const [changing, setChanging] = useState(false);
	const [changed, setChanged] = useState(false);
	useEffect(() => {
		let cancelled = false;
		void fetchAuthMe().then((m) => {
			if (!cancelled && m) setMe(m);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	return (
		<div data-block="account">
			<SettingsCard title="Your account">
				<SettingsRow
					label={me ? `Signed in as ${me.username}` : 'Your account'}
					desc={
						me ? (
							<>
								{me.is_admin ? 'Admin' : 'An account'} on {hostName()}. Account ID{' '}
								<span className="font-mono">{me.principal_id}</span>
							</>
						) : (
							'Couldn’t read which account this is.'
						)
					}
				>
					{me && (
						<PanelButton
							kind="outline"
							onClick={() => void copyText(me.principal_id).then(setCopied)}
						>
							{copied ? 'Copied' : 'Copy ID'}
						</PanelButton>
					)}
				</SettingsRow>
				<SettingsRow
					label="Password"
					desc={
						<span role={changed ? 'status' : undefined}>
							{changed
								? 'Changed. Every other browser was signed out.'
								: 'Changing it signs out every other browser. Paired devices stay paired.'}
						</span>
					}
				>
					<PanelButton kind="outline" onClick={() => setChanging(true)}>
						Change…
					</PanelButton>
				</SettingsRow>
				<SettingsRow
					label="This browser"
					desc="Signing out here doesn’t remove a lost phone. Do that in Phone and other devices."
				>
					<PanelButton kind="outline" onClick={() => setSigningOut(true)}>
						Sign out…
					</PanelButton>
				</SettingsRow>
			</SettingsCard>
			<SignOut open={signingOut} onClose={() => setSigningOut(false)} />
			{changing && (
				<ChangePassword onClose={() => setChanging(false)} onDone={() => setChanged(true)} />
			)}
		</div>
	);
}

function SignOut({ open, onClose }: { open: boolean; onClose: () => void }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	return (
		<ConfirmDialog
			open={open}
			state="account-sign-out"
			title="Sign out of this browser?"
			keep="Stay signed in"
			act="Sign out"
			acting="Signing out…"
			busy={busy}
			error={error}
			onClose={() => {
				setError(null);
				onClose();
			}}
			onConfirm={() => {
				setBusy(true);
				setError(null);
				void signOut().then((why) => {
					if (why === null) return;
					setBusy(false);
					setError(why);
				});
			}}
		>
			<p className="m-0">
				You need your password to come back. Agents on {hostName()} keep working, and your paired
				devices stay paired.
			</p>
		</ConfirmDialog>
	);
}

function ChangePassword({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
	const [current, setCurrent] = useState('');
	const [next, setNext] = useState('');
	const [again, setAgain] = useState('');
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<{
		at: 'current' | 'next' | 'again' | 'form';
		text: string;
	} | null>(null);
	const at = (where: 'current' | 'next' | 'again') =>
		problem?.at === where ? problem.text : undefined;

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy) return;
		if (!current) return setProblem({ at: 'current', text: 'Type your current password.' });
		if (next.length < MIN_PASSWORD) {
			return setProblem({ at: 'next', text: `Use ${MIN_PASSWORD} characters or more.` });
		}
		if (next !== again) {
			return setProblem({ at: 'again', text: 'These don’t match. Type the same password twice.' });
		}
		setProblem(null);
		setBusy(true);
		const r = await changePassword(current, next);
		setBusy(false);
		if (!r.ok) return setProblem({ at: r.at, text: r.message });
		onDone();
		onClose();
	};

	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent data-state="account-password" className={DIALOG}>
				<DialogHead title="Change your password">
					It signs out every other browser. Paired devices stay paired.
				</DialogHead>
				<form onSubmit={submit} noValidate>
					<div className={DIALOG_BODY}>
						<Field
							label="Current password"
							type="password"
							autoComplete="current-password"
							value={current}
							onChange={(e) => setCurrent(e.target.value)}
							problem={at('current')}
						/>
						<Field
							label="New password"
							type="password"
							autoComplete="new-password"
							value={next}
							onChange={(e) => setNext(e.target.value)}
							hint={`${MIN_PASSWORD} characters or more.`}
							problem={at('next')}
						/>
						<Field
							label="New password again"
							type="password"
							autoComplete="new-password"
							value={again}
							onChange={(e) => setAgain(e.target.value)}
							problem={at('again')}
						/>
						{problem?.at === 'form' && <Problem>{problem.text}</Problem>}
					</div>
					<DialogFoot>
						<PanelButton kind="quiet" disabled={busy} onClick={onClose}>
							Cancel
						</PanelButton>
						<PanelButton kind="primary" type="submit" aria-disabled={busy || undefined}>
							{busy ? 'Changing…' : 'Change password'}
						</PanelButton>
					</DialogFoot>
				</form>
			</DialogContent>
		</Dialog>
	);
}
