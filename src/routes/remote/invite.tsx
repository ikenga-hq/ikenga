import { createFileRoute } from '@tanstack/react-router';
import { type FormEvent, useEffect, useRef, useState } from 'react';

import {
	CoverPage,
	Field,
	hostName,
	Problem,
	WideButton,
	Working,
} from '@/components/ui/outside-page';
import { PanelButton } from '@/components/ui/panel-button';
import { ROLE_NAMES } from '@/lib/access/words';
import { Choice } from '@/shell/settings/section';

import { markShareLanding } from '@/shell/people/share-landing';
import { type ShareSelection, setShareMode } from '@/lib/transport';
import {
	type AuthMe,
	fetchAuthMe,
	serverFailed,
	signInWithPassword,
	unreachable,
} from '@/lib/transport/t1-session';

// `/remote/invite#t=<token>` — accepting a "Share kola" invite (G-ACCESS §7.3,
// WP-76; T1 only). The token rides the fragment, so it never reaches a server
// log. The page inspects the invite (`POST /access/invite/inspect`), then
// accepts it as the signed-in account (form 1) or — only when the invite
// allows it (N-11 / DEC-85) — with a new username and password (form 2),
// which the server provisions in one transaction with the membership. On
// success the tab opens the shared project in share mode (§4.5.2).
//
// A signed-out browser never reaches the router on a T1 server: the boot
// path renders `ReauthOverlay`, which shows this page for `/remote/invite`.
export const Route = createFileRoute('/remote/invite')({
	component: () => <InvitePage />,
});

/** `POST /access/invite/inspect`'s body (§7.3). */
export interface InviteInfo {
	project_name: string;
	owner_username: string | null;
	role: 'operator' | 'reviewer' | 'guest';
	scope: 'project' | 'artifact';
	artifact_path?: string;
	expires_at: number;
	member_expires_at?: number;
	allow_new_account: boolean;
}

export interface AcceptedShare {
	projectKey: string;
	ownerPrincipalId: string;
	projectId: string;
	projectName: string;
	ownerUsername?: string | null;
	role: 'operator' | 'reviewer' | 'guest';
	/** Fixed at issue (§7.2); absent from an older server → project. */
	scope?: 'project' | 'artifact';
	artifactPath?: string | null;
}

/** What a role normally gives. The owner can change it for their project, and
 *  an invitation doesn't say whether they did. */
const NORMALLY: Record<InviteInfo['role'], string> = {
	operator: 'read and change files, watch sessions and answer agents’ requests',
	reviewer: 'read files and sessions, and comment',
	guest: 'open and comment on what was shared, for a while',
};

const day = (ms: number) =>
	new Date(ms).toLocaleDateString(undefined, {
		day: 'numeric',
		month: 'long',
		...(new Date(ms).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
	});

/** The token in `#t=…`, or null. */
export function tokenFromHash(hash: string): string | null {
	const m = /(?:^#|&)t=([^&]+)/.exec(hash);
	if (!m?.[1]) return null;
	const t = decodeURIComponent(m[1]);
	return t.startsWith('iki1.') ? t : null;
}

// The token is read once and the fragment is then dropped from the address
// bar. A signed-in visit mounts this page a second time (inside the workspace
// frame), and that mount would find an empty fragment and report the link as
// incomplete, so the first token read is kept for the rest of the page visit.
let capturedToken: string | null = null;

/** The token from `hash`, else the one captured earlier in this page visit. */
export function captureInviteToken(hash: string): string | null {
	const t = tokenFromHash(hash);
	if (t) capturedToken = t;
	return t ?? capturedToken;
}

export function __resetInviteTokenForTests() {
	capturedToken = null;
}

/** What stopped an invitation: the whole page says it, or one field does. */
export type InviteProblem =
	| { at: 'page'; title: string; text: string; go?: 'app' | 'retry' }
	| { at: 'username' | 'password' | 'form'; text: string };

const UNREACHABLE = (): InviteProblem => ({
	at: 'page',
	title: 'Couldn’t open the invitation',
	text: unreachable(),
	go: 'retry',
});

/** An `{ok:false, error, message}` body, in the page's words. The server gives
 *  one answer for an invitation that ran out, was used or was cancelled. */
export function inviteProblem(
	status: number,
	body: { error?: string; message?: string } | null
): InviteProblem {
	const said = body?.message ?? '';
	if (status === 410) {
		return {
			at: 'page',
			title: 'This invitation doesn’t work any more',
			text: 'It may have expired, been used or been cancelled. Ask the person who invited you for a new one. If you already joined, sign in.',
			go: 'app',
		};
	}
	if (status === 429) {
		return {
			at: 'page',
			title: 'Too many tries',
			text: 'Invitations were tried too often from this network. Wait a few minutes, then open the link again.',
			go: 'retry',
		};
	}
	if (status === 409) {
		if (/already have access/.test(said)) {
			return {
				at: 'page',
				title: 'You already have access',
				text: 'This account is already on that project. It’s in People, under Shared with you.',
				go: 'app',
			};
		}
		if (/your own project/.test(said)) {
			return {
				at: 'page',
				title: 'This is your own project',
				text: 'The invitation is for someone else. You don’t need it.',
				go: 'app',
			};
		}
		return { at: 'username', text: 'That name isn’t available. Choose another.' };
	}
	if (status === 400) {
		if (/password/.test(said)) {
			return {
				at: 'password',
				text: /at most/.test(said)
					? 'Use a shorter password.'
					: `Use ${MIN_PASSWORD} characters or more.`,
			};
		}
		if (/username/.test(said)) return { at: 'username', text: NAME_RULE };
	}
	if (status === 403 && /max_accounts/.test(said)) {
		return {
			at: 'form',
			text: `${hostName()} has no room for another account. Ask the person who runs it.`,
		};
	}
	if (status === 403) {
		return { at: 'form', text: 'This invitation is only for someone who already has an account.' };
	}
	if (status === 401) return { at: 'form', text: 'You were signed out. Sign in to join.' };
	return { at: 'form', text: serverFailed(status) };
}

const MIN_PASSWORD = 12;
const NAME_RULE = 'Use letters, digits and hyphens, starting with a letter. 26 characters at most.';

async function post(
	path: string,
	body: unknown
): Promise<{ status: number; json: Record<string, unknown> | null }> {
	const res = await fetch(path, {
		method: 'POST',
		credentials: 'same-origin',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	let json: Record<string, unknown> | null = null;
	try {
		json = (await res.json()) as Record<string, unknown>;
	} catch {
		json = null;
	}
	return { status: res.status, json };
}

/** The share selection an accepted invite opens (§4.5.2): scope and
 *  artifact as fixed at issue, so a Guest lands artifact-scoped (WP76-R7). */
export function selectionFromAccept(share: AcceptedShare): ShareSelection {
	const artifact = share.scope === 'artifact' || !!share.artifactPath;
	return {
		projectKey: share.projectKey,
		projectId: share.projectId,
		projectName: share.projectName,
		ownerUsername: share.ownerUsername ?? null,
		role: share.role,
		scope: artifact ? 'artifact' : 'project',
		...(artifact && share.artifactPath ? { artifactPath: share.artifactPath } : {}),
	};
}

function enter(share: AcceptedShare | undefined) {
	if (share) {
		const sel = selectionFromAccept(share);
		setShareMode(sel);
		// An artifact Guest cannot list files: land on the shared one.
		markShareLanding(sel.projectKey, sel.scope);
	}
	window.location.assign('/');
}

type Phase =
	| { kind: 'loading' }
	| { kind: 'stopped'; problem: Extract<InviteProblem, { at: 'page' }> }
	| { kind: 'ready'; info: InviteInfo; me: AuthMe | null }
	| { kind: 'accepted'; projectName: string };

/** Who invited you, as what, to what, and until when. */
function About({ info }: { info: InviteInfo }) {
	return (
		<>
			<p className="m-0 text-foreground">
				{info.owner_username ?? 'Someone'} invited you as {info.role === 'operator' ? 'an' : 'a'}{' '}
				<b className="font-semibold">{ROLE_NAMES[info.role]}</b>
				{info.scope === 'artifact' && (
					<>
						, for one file:{' '}
						<span className="font-mono text-xs">
							{info.artifact_path ?? 'its name isn’t known'}
						</span>
					</>
				)}
				.
			</p>
			<p className="m-0 pt-1">
				Normally that means you can {NORMALLY[info.role]}.
				{info.member_expires_at ? ` Access ends on ${day(info.member_expires_at)}.` : ''}
			</p>
		</>
	);
}

export function InvitePage() {
	const [token] = useState(() =>
		typeof window === 'undefined' ? null : captureInviteToken(window.location.hash)
	);
	const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
	const [tries, setTries] = useState(0);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<Exclude<InviteProblem, { at: 'page' }> | null>(null);
	const [form, setForm] = useState<'signin' | 'create'>('signin');
	const [username, setUsername] = useState('');
	const [password, setPassword] = useState('');
	const first = useRef<HTMLInputElement | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `tries` is "Try again"
	useEffect(() => {
		if (!token) {
			setPhase({
				kind: 'stopped',
				problem: {
					at: 'page',
					title: 'This link isn’t complete',
					text: 'Part of it is missing. Open the whole link you were sent, or ask for it again.',
					// This page covers the app, so there is always a way out.
					go: 'app',
				},
			});
			return;
		}
		// The token stays in memory only; drop it from the address bar.
		try {
			window.history.replaceState(null, '', window.location.pathname);
		} catch {
			// Leave the URL as it is.
		}
		let cancelled = false;
		setPhase({ kind: 'loading' });
		void (async () => {
			let next: Phase;
			try {
				const [inspected, me] = await Promise.all([
					post('/access/invite/inspect', { token }),
					fetchAuthMe(),
				]);
				if (inspected.status === 200 && inspected.json) {
					const info = inspected.json as unknown as InviteInfo;
					if (!cancelled) setForm(info.allow_new_account ? 'create' : 'signin');
					next = { kind: 'ready', info, me };
				} else {
					const p = inviteProblem(inspected.status, inspected.json);
					next = {
						kind: 'stopped',
						problem:
							p.at === 'page'
								? p
								: { at: 'page', title: 'Couldn’t open the invitation', text: p.text, go: 'retry' },
					};
				}
			} catch {
				next = { kind: 'stopped', problem: UNREACHABLE() as { at: 'page' } & InviteProblem };
			}
			if (!cancelled) setPhase(next);
		})();
		return () => {
			cancelled = true;
		};
	}, [token, tries]);

	const accept = async (body: Record<string, unknown>) => {
		let r: Awaited<ReturnType<typeof post>>;
		try {
			r = await post('/access/invite/accept', { token, ...body });
		} catch {
			// It may have arrived with only the answer lost.
			setProblem({
				at: 'form',
				text: `${unreachable()} If you try again and the invitation no longer works, you may have joined already: sign in.`,
			});
			return;
		}
		if (r.status === 200 && r.json?.ok) {
			const share = r.json.share as AcceptedShare | undefined;
			setPhase({ kind: 'accepted', projectName: share?.projectName ?? 'the project' });
			enter(share);
			return;
		}
		const p = inviteProblem(r.status, r.json);
		if (p.at === 'page') setPhase({ kind: 'stopped', problem: p });
		else setProblem(p);
	};

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy || phase.kind !== 'ready') return;
		setProblem(null);
		if (!phase.me) {
			if (!username.trim()) return setProblem({ at: 'username', text: 'Enter a username.' });
			if (form === 'create' && password.length < MIN_PASSWORD) {
				return setProblem({ at: 'password', text: `Use ${MIN_PASSWORD} characters or more.` });
			}
			if (!password) return setProblem({ at: 'password', text: 'Enter your password.' });
		}
		setBusy(true);
		try {
			if (phase.me) {
				await accept({ existing: true });
			} else if (form === 'signin') {
				const signed = await signInWithPassword(username.trim(), password);
				if (!signed.ok) {
					setPassword('');
					setProblem({ at: 'password', text: signed.message });
					return;
				}
				// Signed in, whatever happens to the invitation next.
				const me = await fetchAuthMe();
				if (me) setPhase({ ...phase, me });
				await accept({ existing: true });
			} else {
				await accept({ username: username.trim(), password });
			}
		} finally {
			setBusy(false);
		}
	};

	if (phase.kind === 'loading') {
		return (
			<CoverPage key="loading" state="invite" title="Your invitation">
				<Working>Opening it…</Working>
			</CoverPage>
		);
	}
	if (phase.kind === 'accepted') {
		return (
			<CoverPage key="accepted" state="invite-accepted" title="You’re in">
				<Working>Opening {phase.projectName}…</Working>
			</CoverPage>
		);
	}
	if (phase.kind === 'stopped') {
		const { title, text, go } = phase.problem;
		return (
			<CoverPage
				key="stopped"
				state="invite-stopped"
				title={title}
				lede={
					<p role="alert" className="m-0">
						{text}
					</p>
				}
			>
				{go && (
					<div>
						<PanelButton
							kind="outline"
							onClick={() =>
								go === 'retry' ? setTries((n) => n + 1) : window.location.assign('/')
							}
						>
							{go === 'retry' ? 'Try again' : 'Open Ikenga'}
						</PanelButton>
					</div>
				)}
			</CoverPage>
		);
	}

	const { info, me } = phase;
	const create = form === 'create';
	const at = (where: 'username' | 'password') => (problem?.at === where ? problem.text : undefined);
	return (
		<CoverPage
			key="ready"
			state="invite"
			first={first}
			title={`Join ${info.project_name}`}
			lede={<About info={info} />}
		>
			<form
				onSubmit={submit}
				aria-label="Accept the invitation"
				noValidate
				className="flex flex-col gap-4"
			>
				{me ? (
					<p className="m-0">You’re signed in as {me.username}.</p>
				) : (
					<>
						{info.allow_new_account ? (
							<div>
								<Choice
									label="Account"
									value={form}
									options={[
										{ value: 'create', label: 'Make an account' },
										{ value: 'signin', label: 'I have one' },
									]}
									onChange={(f) => {
										setForm(f);
										setProblem(null);
									}}
								/>
							</div>
						) : (
							<p className="m-0">
								This invitation is for someone who already has an account on {hostName()}.
							</p>
						)}
						<Field
							ref={first}
							label="Username"
							autoComplete="username"
							value={username}
							onChange={(e) => setUsername(e.target.value)}
							problem={at('username')}
						/>
						<Field
							label="Password"
							type="password"
							autoComplete={create ? 'new-password' : 'current-password'}
							value={password}
							onChange={(e) => setPassword(e.target.value)}
							hint={
								create
									? `${MIN_PASSWORD} characters or more. The account is only for ${hostName()}.`
									: undefined
							}
							problem={at('password')}
						/>
					</>
				)}
				{problem?.at === 'form' && <Problem>{problem.text}</Problem>}
				<div className="pt-1">
					<WideButton type="submit" kind="primary" aria-disabled={busy || undefined}>
						{busy
							? 'Joining…'
							: me
								? `Join as ${me.username}`
								: create
									? 'Make account and join'
									: 'Sign in and join'}
					</WideButton>
				</div>
			</form>
		</CoverPage>
	);
}
