// App lock screen — D-05 `locked` (`designs/people.html?state=locked`), WP-72.
//
// Mounted once per window, at the boot root (`boot/primary.tsx` and
// `boot/detached.tsx`), outside the router, so it covers every route and every
// pane. It renders into its own container on <body> and marks everything else
// on the page `inert` while locked, dialogs, menus and messages included, so
// nothing behind it can be read, clicked or focused.
//
// FOCUS (the 1Password bug, research P7-29). 1Password's lock window takes
// focus from the OS Touch ID sheet and blocks it. So this overlay never asks
// the OS for focus: no `setFocus`, no raising the window. It only moves DOM
// focus back to its own field when the window gets focus back by itself (the
// user switched back to it), and it pulls focus back if something inside the
// page tries to take it. An OS prompt, a password manager or another app can
// always take focus and keep it; when the user returns, the field has focus
// again.
//
// It never shows how to remove a forgotten code: someone passing by could be
// reading it. The steps are offered where the lock is turned on, and are in
// docs/forgotten-app-lock.md.

import { Lock } from 'lucide-react';
import {
	type FormEvent,
	type RefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from 'react';
import { createPortal } from 'react-dom';

import { PanelButton } from '@/components/ui/panel-button';
import {
	type AppLockStatus,
	appLockUnlock,
	appLockUnlockBiometric,
	chiList,
	ptyTerminalList,
} from '@/lib/tauri-cmd';
import { isBrowserHost } from '@/lib/transport';

import {
	countGoingRuns,
	lockMetaLine,
	refusedLine,
	stillGoingLine,
	waitWords,
} from './app-lock-model';
import { startAppLockSync, useAppLockStore } from './app-lock-store';
import { D05_FOCUS } from './focus';

/** How many sessions and runs are still going, app-wide (every window's
 *  PTYs, every Chi run), read from the host once when the lock comes up. */
function useStillGoing(): string {
	const [counts, setCounts] = useState<{ sessions: number; runs: number } | null>(null);
	useEffect(() => {
		let cancelled = false;
		Promise.resolve()
			.then(() => Promise.all([ptyTerminalList(), chiList(null, 200)]))
			.then(([terms, runs]) => {
				if (cancelled || !Array.isArray(terms) || !Array.isArray(runs)) return;
				setCounts({
					sessions: terms.filter((t) => t.status === 'running').length,
					runs: countGoingRuns(runs),
				});
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);
	return stillGoingLine(counts?.sessions ?? null, counts?.runs ?? null);
}

/** Mount at the root of each window. Renders nothing until Rust says locked. */
export function AppLockOverlay() {
	useEffect(() => startAppLockSync(), []);
	const status = useAppLockStore((s) => s.status);
	if (!status?.locked) return null;
	return <LockedScreen status={status} />;
}

function LockedScreen({ status }: { status: AppLockStatus }) {
	const container = useLockContainer();
	const rootRef = useRef<HTMLDivElement | null>(null);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const forgotRef = useRef<HTMLButtonElement | null>(null);
	const [forgot, setForgot] = useState(false);

	useHideBehind(container);
	useFocusKeeper(rootRef, inputRef, container !== null, () => setForgot(false));

	// Coming back from "Forgot your code?" returns to where it was opened.
	const was = useRef(forgot);
	useEffect(() => {
		if (was.current && !forgot) forgotRef.current?.focus();
		was.current = forgot;
	}, [forgot]);

	if (!container) return null;
	return createPortal(
		<div
			ref={rootRef}
			data-state="locked"
			role="dialog"
			aria-modal="true"
			aria-labelledby="app-lock-title"
			aria-describedby="app-lock-about"
			// An open dialog underneath turns the mouse off for the whole page.
			className={`${D05_FOCUS} pointer-events-auto fixed inset-0 z-[2147483000] flex overflow-auto bg-[var(--bg-base)] p-6 text-[13px] leading-relaxed text-foreground`}
		>
			<div className="m-auto w-full max-w-[430px]">
				{forgot ? (
					<Forgot onBack={() => setForgot(false)} />
				) : (
					<Unlock
						status={status}
						inputRef={inputRef}
						forgotRef={forgotRef}
						onForgot={() => setForgot(true)}
					/>
				)}
			</div>
		</div>,
		container
	);
}

const TITLE = 'm-0 text-3xl font-semibold leading-tight tracking-tight text-foreground';

function Unlock({
	status,
	inputRef,
	forgotRef,
	onForgot,
}: {
	status: AppLockStatus;
	inputRef: RefObject<HTMLInputElement | null>;
	forgotRef: RefObject<HTMLButtonElement | null>;
	onForgot: () => void;
}) {
	const [secret, setSecret] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [now, setNow] = useState(() => Date.now());
	const setStatus = useAppLockStore((s) => s.setStatus);
	const going = useStillGoing();
	const ids = { field: useId(), error: useId() };

	// When the wait ends, relative to when this status arrived.
	const retryUntil = useRetryDeadline(status.retryInMs);
	const waiting = retryUntil !== null && retryUntil > now;
	useEffect(() => {
		if (retryUntil === null) return;
		const t = setInterval(() => setNow(Date.now()), 500);
		return () => clearInterval(t);
	}, [retryUntil]);
	const wasWaiting = useRef(waiting);
	useEffect(() => {
		if (wasWaiting.current && !waiting) setError(null);
		wasWaiting.current = waiting;
	}, [waiting]);

	const run = async (unlock: () => ReturnType<typeof appLockUnlock>) => {
		setBusy(true);
		try {
			const outcome = await unlock();
			setSecret('');
			setNow(Date.now());
			if (!outcome.ok) setError(refusedLine(outcome.error, outcome.status));
			setStatus(outcome.status);
		} catch (err) {
			setError(
				`Couldn’t check the code. ${err instanceof Error ? err.message : String(err)} Try again.`
			);
		} finally {
			setBusy(false);
			inputRef.current?.focus();
		}
	};
	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (busy || waiting) return;
		if (!secret) {
			setError('Type your code first.');
			inputRef.current?.focus();
			return;
		}
		void run(() => appLockUnlock(secret));
	};

	// `now` ticks twice a second, so it can be a moment older than the answer.
	const wait =
		waiting && retryUntil !== null
			? waitWords(Math.min(retryUntil - now, status.retryInMs ?? 0))
			: null;
	return (
		<>
			<Lock aria-hidden className="mb-3 h-6 w-6 text-muted-foreground" strokeWidth={1.6} />
			<h1 id="app-lock-title" className={TITLE} style={{ fontFamily: 'var(--font-display)' }}>
				Locked
			</h1>
			<p id="app-lock-about" className="m-0 pt-1 text-muted-foreground">
				{lockMetaLine(status)}
			</p>
			<form className="flex flex-col gap-1.5 pt-5" onSubmit={submit} noValidate>
				<label htmlFor={ids.field} className="font-medium">
					PIN or passphrase
				</label>
				<div className="flex gap-2">
					<input
						ref={inputRef}
						id={ids.field}
						type="password"
						autoComplete="current-password"
						spellCheck={false}
						value={secret}
						// Not `disabled` during a wait: that would drop the keyboard's place.
						readOnly={waiting}
						onChange={(e) => {
							setSecret(e.target.value);
							setError(null);
						}}
						aria-invalid={error !== null}
						aria-describedby={ids.error}
						className={`h-8 min-w-0 flex-1 rounded-[var(--radius-md)] border bg-[var(--bg-sunken)] px-2.5 text-[13px] text-foreground outline-none read-only:opacity-60 ${
							error ? 'border-[var(--danger-mark)]' : 'border-[var(--edge)]'
						}`}
					/>
					<PanelButton
						type="submit"
						kind={waiting ? 'outline' : 'primary'}
						aria-disabled={busy || waiting}
					>
						{busy ? 'Checking…' : 'Unlock'}
					</PanelButton>
				</div>
				<div id={ids.error} className="min-h-5 text-xs text-[var(--danger-text)]">
					{/* Read out once, as it was; the seconds then count down in silence. */}
					<span role="alert" className={wait ? 'sr-only' : undefined}>
						{error}
					</span>
					{wait && <span aria-hidden>That’s not the code. Try again in {wait}.</span>}
				</div>
				{status.biometric.available && status.method === 'os' && (
					<PanelButton
						kind="outline"
						aria-disabled={busy}
						onClick={() => {
							if (!busy) void run(appLockUnlockBiometric);
						}}
					>
						Use {status.biometric.label}
					</PanelButton>
				)}
			</form>
			<p className="m-0 pt-2 text-muted-foreground">{going}</p>
			<div className="-ml-3 pt-4">
				<PanelButton ref={forgotRef} kind="quiet" onClick={onForgot}>
					Forgot your code?
				</PanelButton>
			</div>
		</>
	);
}

function Forgot({ onBack }: { onBack: () => void }) {
	const back = useRef<HTMLButtonElement>(null);
	useEffect(() => back.current?.focus(), []);
	return (
		<>
			<h1 id="app-lock-title" className={TITLE} style={{ fontFamily: 'var(--font-display)' }}>
				Forgot your code?
			</h1>
			<div id="app-lock-about" className="flex flex-col gap-3 pt-3 pb-4">
				<p className="m-0">
					Nobody can reset it from this screen, and Ikenga can’t send it to you.
				</p>
				<p className="m-0 text-muted-foreground">
					{isBrowserHost()
						? 'The person who runs this Ikenga server can take the lock off.'
						: 'You can take the lock off from outside Ikenga, while signed in to this computer.'}{' '}
					You were offered the steps when you turned the lock on. They’re also in the Ikenga guide,
					under Forgotten app lock. Your work and secrets aren’t touched.
				</p>
			</div>
			<PanelButton ref={back} kind="outline" onClick={onBack}>
				Back
			</PanelButton>
		</>
	);
}

/** A dedicated container on <body>, outside the (inert) app root. */
function useLockContainer(): HTMLElement | null {
	const [el, setEl] = useState<HTMLElement | null>(null);
	useLayoutEffect(() => {
		const node = document.createElement('div');
		node.setAttribute('data-app-lock', '');
		document.body.appendChild(node);
		setEl(node);
		return () => {
			node.remove();
		};
	}, []);
	return el;
}

/**
 * While locked, nothing else on the page can be read, clicked or focused: the
 * app, and everything drawn beside it on <body> (dialogs, menus, tooltips,
 * messages), whether it was there already or arrives later. Each element gets
 * back exactly what it had.
 */
function useHideBehind(lock: HTMLElement | null) {
	useLayoutEffect(() => {
		if (!lock) return;
		const hidden = new Set<Element>();
		const hide = () => {
			for (const el of document.body.children) {
				if (el === lock || hidden.has(el) || el.hasAttribute('inert')) continue;
				el.setAttribute('inert', '');
				hidden.add(el);
			}
		};
		hide();
		const observer = new MutationObserver(hide);
		observer.observe(document.body, { childList: true });
		// What is underneath closes on a click or a focus outside it. The lock's
		// own aren't those, so it stays as it was left.
		const keep = (e: Event) => e.stopPropagation();
		for (const type of KEPT_IN) lock.addEventListener(type, keep);
		return () => {
			observer.disconnect();
			for (const type of KEPT_IN) lock.removeEventListener(type, keep);
			for (const el of hidden) el.removeAttribute('inert');
		};
	}, [lock]);
}
const KEPT_IN = ['pointerdown', 'mousedown', 'touchstart', 'click', 'focusin'] as const;

/**
 * Keep focus and keys on the lock without ever asking the OS for focus.
 *
 * - The field is focused when the lock mounts, and again whenever the window
 *   gets focus back by itself (`window` `focus`). The OS decides when that
 *   happens, which is what lets a Windows Hello / Touch ID / password-manager
 *   prompt keep focus while it's up.
 * - A `focusin` outside the lock (something in the page taking focus) is
 *   sent back to the field.
 * - Escape goes back from "Forgot your code?", and no further: a dialog
 *   underneath would close on it.
 * - Keys aimed outside the lock are dropped. Keys inside it stop at
 *   <document>, so the window-level key dispatcher (⌘K, pane keys, …) never
 *   sees them.
 */
function useFocusKeeper(
	rootRef: RefObject<HTMLDivElement | null>,
	inputRef: RefObject<HTMLInputElement | null>,
	active: boolean,
	onEscape: () => void
) {
	const escapeRef = useRef(onEscape);
	escapeRef.current = onEscape;
	useEffect(() => {
		if (!active) return;
		const inside = (node: EventTarget | null) =>
			node instanceof Node && rootRef.current !== null && rootRef.current.contains(node);
		const focusField = () => {
			const input = inputRef.current;
			if (input && !input.disabled) input.focus({ preventScroll: true });
			else rootRef.current?.querySelector<HTMLElement>('button:not([disabled])')?.focus();
		};

		const raf = requestAnimationFrame(focusField);
		const onWindowFocus = () => focusField();
		const onFocusIn = (e: FocusEvent) => {
			if (!inside(e.target)) focusField();
		};
		const onKeyCapture = (e: KeyboardEvent) => {
			if (inside(e.target)) {
				if (e.key === 'Escape') {
					e.preventDefault();
					e.stopImmediatePropagation();
					escapeRef.current();
				}
				return;
			}
			e.preventDefault();
			e.stopImmediatePropagation();
			focusField();
		};
		const onKeyBubble = (e: KeyboardEvent) => {
			if (inside(e.target)) e.stopPropagation();
		};

		window.addEventListener('focus', onWindowFocus);
		document.addEventListener('focusin', onFocusIn, true);
		window.addEventListener('keydown', onKeyCapture, true);
		document.addEventListener('keydown', onKeyBubble);
		return () => {
			cancelAnimationFrame(raf);
			window.removeEventListener('focus', onWindowFocus);
			document.removeEventListener('focusin', onFocusIn, true);
			window.removeEventListener('keydown', onKeyCapture, true);
			document.removeEventListener('keydown', onKeyBubble);
		};
	}, [active, rootRef, inputRef]);
}

/** Turn a relative `retryInMs` into an absolute deadline, once per status. */
function useRetryDeadline(retryInMs: number | null): number | null {
	const [deadline, setDeadline] = useState<number | null>(() =>
		retryInMs ? Date.now() + retryInMs : null
	);
	useEffect(() => {
		setDeadline(retryInMs ? Date.now() + retryInMs : null);
	}, [retryInMs]);
	return deadline;
}
