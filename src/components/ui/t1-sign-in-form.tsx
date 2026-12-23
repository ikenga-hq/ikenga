// Signing in to a server with accounts: a username and a password, or a
// pairing code (G-ACCESS §2.2; G-PRINCIPAL §2.4). There is no other way in.
//
// `ReauthOverlay` shows it when a browser has no session, and when one ended.
// What went wrong never says whether the account exists: the server doesn't
// either, and takes as long to answer.

import { type FormEvent, useEffect, useRef, useState } from 'react';

import { useReauthStore } from '@/lib/transport/reauth-store';
import { currentPrincipal } from '@/lib/transport/t1-session';
import { waitWords } from '@/shell/people/app-lock-model';

import { CoverPage, Field, hostName, useWait, WideButton } from './outside-page';

export function T1SignInForm() {
	const errorMsg = useReauthStore((s) => s.errorMsg);
	const retryAt = useReauthStore((s) => s.retryAt);
	const signIn = useReauthStore((s) => s.signIn);
	const setMode = useReauthStore((s) => s.setMode);
	// A session that ended mid-use (expired, signed out elsewhere, password
	// changed) still knows who it was: prefill that name.
	const previous = currentPrincipal();
	const [username, setUsername] = useState(previous?.username ?? '');
	const [password, setPassword] = useState('');
	const [loading, setLoading] = useState(false);
	const first = useRef<HTMLInputElement | null>(null);
	const secret = useRef<HTMLInputElement | null>(null);
	const left = useWait(retryAt);
	const waiting = left > 0;

	// The wait is over: what it said no longer holds.
	const waited = useRef(false);
	useEffect(() => {
		if (waited.current && !waiting) useReauthStore.setState({ errorMsg: null, retryAt: null });
		waited.current = waiting;
	}, [waiting]);

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (loading || waiting) return;
		setLoading(true);
		try {
			if (!(await signIn(username, password))) {
				setPassword('');
				secret.current?.focus();
			}
		} finally {
			setLoading(false);
		}
	};

	return (
		<CoverPage
			state="sign-in"
			first={first}
			title={previous ? 'Sign in again' : 'Sign in'}
			lede={
				previous
					? `Your session ended. Agents on ${hostName()} keep working.`
					: `Use your account on ${hostName()}.`
			}
		>
			<form onSubmit={submit} aria-label="Sign in" noValidate className="flex flex-col gap-4">
				<Field
					ref={previous ? undefined : first}
					label="Username"
					name="username"
					autoComplete="username"
					value={username}
					onChange={(e) => setUsername(e.target.value)}
				/>
				<Field
					ref={(el) => {
						secret.current = el;
						if (previous) first.current = el;
					}}
					label="Password"
					name="password"
					type="password"
					autoComplete="current-password"
					value={password}
					onChange={(e) => setPassword(e.target.value)}
					problem={errorMsg}
				/>
				<div className="flex flex-col gap-3 pt-1">
					<WideButton type="submit" kind="primary" aria-disabled={loading || waiting || undefined}>
						{loading ? 'Signing in…' : waiting ? `Wait ${waitWords(left)}` : 'Sign in'}
					</WideButton>
					<WideButton kind="outline" onClick={() => setMode('pair')}>
						Pair with a code instead
					</WideButton>
				</div>
			</form>
			<p className="m-0 text-xs text-muted-foreground">
				No account? The person who runs {hostName()} can make one, or someone who works here can
				invite you.
			</p>
		</CoverPage>
	);
}
