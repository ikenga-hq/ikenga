import { type FormEvent, lazy, Suspense, useRef, useState } from 'react';

import { isDeviceSession } from '@/lib/transport/device-session';
import { useReauthStore } from '@/lib/transport/reauth-store';
import { isT1Session } from '@/lib/transport/t1-session';
import { ShareSession } from '@/shell/people/share-session';

import { CoverPage, Field, hostName, WideButton } from './outside-page';
import { T1SignInForm } from './t1-sign-in-form';

// WP-76 (G-ACCESS §7.3): a signed-out browser on a T1 server boots straight
// into this overlay, so an invite link (`/remote/invite#t=…`) is answered
// here — the invitee may have no account yet.
const InvitePage = lazy(() =>
	import('@/routes/remote/invite').then((m) => ({ default: m.InvitePage }))
);

/** Whether this tab was opened on an invite link. */
function onInvitePath(): boolean {
	if (typeof window === 'undefined') return false;
	const p = window.location.pathname;
	return p === '/remote/invite' || p.startsWith('/remote/invite/');
}

/** Where a code comes from. */
const CODE_FROM = 'Settings, Phone and other devices, Pair a device';

/**
 * Pairing with a code (G-ACCESS §3.12, WP-74b), beside the T0 token and the T1
 * password. A browser with no credential at all, or a paired device whose
 * access ended, gets a code field; pairing itself runs at `/remote/pair` (the
 * code travels in the `#c=` fragment, never to the server's logs).
 */
function PairThisDevice() {
	const errorMsg = useReauthStore((s) => s.errorMsg);
	const pairWithCode = useReauthStore((s) => s.pairWithCode);
	const setMode = useReauthStore((s) => s.setMode);
	const [code, setCode] = useState('');
	const first = useRef<HTMLInputElement | null>(null);
	const again = isDeviceSession();
	return (
		<CoverPage
			state="reauth-pair"
			first={first}
			title={again ? 'Pair this browser again' : 'Pair this browser'}
			lede={
				again
					? `Its access to ${hostName()} ended. Someone removed it, or it wasn’t used for a long time.`
					: `With a code from the computer or a browser that already uses ${hostName()}.`
			}
		>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					if (!pairWithCode(code)) first.current?.focus();
				}}
				aria-label="Pair this browser"
				noValidate
				className="flex flex-col gap-4"
			>
				<Field
					ref={first}
					label="Code"
					hint={`There, open ${CODE_FROM}. It shows a code, and asks before this browser gets in.`}
					value={code}
					onChange={(e) => setCode(e.target.value.toUpperCase())}
					autoCapitalize="characters"
					autoComplete="one-time-code"
					maxLength={9}
					className="font-mono tracking-[0.2em]"
					problem={errorMsg}
				/>
				<div className="flex flex-col gap-3 pt-1">
					<WideButton type="submit" kind="primary">
						Continue
					</WideButton>
					<WideButton kind="outline" onClick={() => setMode('auto')}>
						{isT1Session() ? 'Sign in with a password instead' : 'Use the access token instead'}
					</WideButton>
				</div>
			</form>
		</CoverPage>
	);
}

/** One person's server: its access token. */
function AccessToken() {
	const token = useReauthStore((s) => s.tokenInput);
	const setToken = useReauthStore((s) => s.setTokenInput);
	const errorMsg = useReauthStore((s) => s.errorMsg);
	const reconnect = useReauthStore((s) => s.reconnect);
	const setMode = useReauthStore((s) => s.setMode);
	const firstVisit = useReauthStore((s) => s.reason) === 'first-visit';
	const [loading, setLoading] = useState(false);
	const first = useRef<HTMLInputElement | null>(null);

	const connect = async (e: FormEvent) => {
		e.preventDefault();
		if (loading) return;
		setLoading(true);
		try {
			if (!(await reconnect(token))) first.current?.focus();
		} finally {
			setLoading(false);
		}
	};

	return (
		<CoverPage
			state="access-token"
			first={first}
			title={firstVisit ? 'Connect to Ikenga' : 'Connect again'}
			lede={
				firstVisit
					? `${hostName()} asks for its access token.`
					: 'The access token this tab had no longer works. Ikenga usually has a new one after it restarts.'
			}
		>
			<form onSubmit={connect} aria-label="Connect" noValidate className="flex flex-col gap-4">
				<Field
					ref={first}
					label="Access token"
					hint="This tab forgets it when you close it."
					type="password"
					autoComplete="off"
					value={token}
					onChange={(e) => setToken(e.target.value)}
					className="font-mono"
					problem={errorMsg}
				/>
				<div className="flex flex-col gap-3 pt-1">
					<WideButton type="submit" kind="primary" aria-disabled={loading || undefined}>
						{loading ? 'Connecting…' : 'Connect'}
					</WideButton>
					<WideButton kind="outline" onClick={() => setMode('pair')}>
						Pair with a code instead
					</WideButton>
				</div>
			</form>
		</CoverPage>
	);
}

/**
 * The session chrome every browser boot root renders: whose project this is
 * (G-ACCESS §4.5.2, WP-76) and, when a credential is needed, the page that asks
 * for it. `strip`: this root has no workspace to show the project line in.
 */
export function ReauthOverlay({ strip = false }: { strip?: boolean }) {
	return (
		<>
			<ShareSession strip={strip} />
			<ReauthDialog />
		</>
	);
}

function ReauthDialog() {
	const isOpen = useReauthStore((s) => s.isOpen);
	const mode = useReauthStore((s) => s.mode);
	if (!isOpen) return null;
	if (mode === 'pair') return <PairThisDevice />;
	if (!isT1Session()) return <AccessToken />;
	// T1: there is no token to paste; people sign in (G-PRINCIPAL §2.4), or
	// accept an invitation (§7.3).
	if (onInvitePath()) {
		return (
			<Suspense fallback={null}>
				<InvitePage />
			</Suspense>
		);
	}
	return <T1SignInForm />;
}
