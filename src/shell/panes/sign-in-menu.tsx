// Whether a package's web page stays signed in (the key in its pane's toolbar).
// The choice is the person's and kept by the host; a package can't set it.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, LogOut } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { IconButton } from '@/components/ui/icon-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { signInAnswered, START_OVER, START_OVER_MEANS } from '@/components/pkg/sign-in-question';
import type { PaneId, PaneView } from '@/lib/panes/types';
import { personOnly } from '@/lib/person-only';
import {
	isRemoteWebSession,
	type PkgSignInChoice,
	pkgWebviewClearSession,
	pkgWebviewSignIn,
	pkgWebviewSignInChoose,
	pkgWebviewSignInStartOver,
} from '@/lib/tauri-cmd';
import { SmallButton } from '@/shell/changes/bits';
import { useWebviewRoute } from './pane-views';

const CHOICES: { id: PkgSignInChoice; label: string; detail?: string }[] = [
	{ id: 'stay', label: 'Stay signed in', detail: 'Until you sign out' },
	{ id: 'out-on-close', label: 'Sign out when Ikenga closes' },
	{ id: 'ask', label: 'Ask each time', detail: 'When you first open it after Ikenga starts' },
];
const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SignInMenu({ view, paneId }: { view: PaneView | undefined; paneId: PaneId }) {
	const route = useWebviewRoute(view);
	const [open, setOpen] = useState(false);
	// Such pages are only on the desktop.
	if (!route || isRemoteWebSession()) return null;
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<IconButton title="Sign-in for this page" aria-label="Sign-in for this page">
					<KeyRound className="h-3.5 w-3.5" />
				</IconButton>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-[300px] p-3 text-[13px]">
				<SignIn pkgId={route.pkg_id} paneId={paneId} onDone={() => setOpen(false)} />
			</PopoverContent>
		</Popover>
	);
}

function SignIn({ pkgId, paneId, onDone }: { pkgId: string; paneId: PaneId; onDone: () => void }) {
	const client = useQueryClient();
	const key = ['pkg-sign-in', pkgId];
	const now = useQuery({
		queryKey: key,
		queryFn: () => pkgWebviewSignIn(pkgId),
		staleTime: 0,
		retry: false,
	});
	const choose = useMutation({
		mutationFn: (choice: PkgSignInChoice) => pkgWebviewSignInChoose(pkgId, choice),
		onSettled: () => client.invalidateQueries({ queryKey: key }),
	});
	const signOut = useMutation({
		mutationFn: () => pkgWebviewClearSession(pkgId, paneId),
		onSuccess: () => {
			// The question may still have been open.
			signInAnswered(pkgId);
			onDone();
		},
	});
	const startOver = useMutation({
		mutationFn: pkgWebviewSignInStartOver,
		onSuccess: () => {
			signInAnswered();
			return client.invalidateQueries({ queryKey: ['pkg-sign-in'] });
		},
	});
	const failed = startOver.error
		? `That didn’t work: ${said(startOver.error)}`
		: choose.error
			? `Your choice wasn’t kept: ${said(choose.error)}`
			: signOut.error
				? `You are still signed in: ${said(signOut.error)}`
				: null;
	const chosen = choose.isPending ? choose.variables : now.data?.choice;
	// The focus starts on what is chosen. Nothing can be pressed before that is
	// known: it would start on "Sign out now", and a second Enter would do it.
	const box = useRef<HTMLDivElement>(null);
	const known = !now.isPending;
	useEffect(() => {
		if (known) box.current?.querySelector<HTMLInputElement>('input:checked')?.focus();
	}, [known]);
	return (
		<div ref={box} className="flex flex-col">
			<h4 className="m-0 mb-1 font-semibold">Sign-in for this page</h4>
			{now.data?.canChoose ? (
				<fieldset className="m-0 flex flex-col border-0 p-0" disabled={choose.isPending}>
					<legend className="sr-only">How long you stay signed in</legend>
					{CHOICES.map((c) => (
						<label
							key={c.id}
							className="flex min-h-[34px] cursor-pointer items-start gap-2.5 py-1.5"
						>
							<input
								{...personOnly}
								type="radio"
								name={`sign-in-${paneId}`}
								checked={chosen === c.id}
								onChange={() => choose.mutate(c.id)}
								className="mt-0.5 size-4 shrink-0 accent-foreground"
							/>
							<span className="flex flex-col">
								{c.label}
								{c.detail && <span className="text-xs text-muted-foreground">{c.detail}</span>}
							</span>
						</label>
					))}
				</fieldset>
			) : (
				now.data && (
					<p className="m-0 mb-1 text-muted-foreground">Stays signed in until you sign out.</p>
				)
			)}
			{now.error && (
				<div className="mb-1 flex flex-col items-start gap-2">
					<p role="alert" className="m-0 [overflow-wrap:anywhere]">
						Your sign-in choices couldn’t be read. {START_OVER_MEANS}{' '}
						<span className="text-muted-foreground">{said(now.error)}</span>
					</p>
					<SmallButton
						{...personOnly}
						disabled={startOver.isPending}
						onClick={() => startOver.mutate()}
					>
						{START_OVER}
					</SmallButton>
				</div>
			)}
			<button
				type="button"
				{...personOnly}
				disabled={!known || signOut.isPending}
				onClick={() => signOut.mutate()}
				className="mt-1 flex min-h-[34px] items-center gap-2.5 border-0 border-t border-solid border-border bg-transparent px-0 pt-1.5 text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
			>
				<LogOut aria-hidden className="size-4 text-muted-foreground" strokeWidth={1.75} />
				{signOut.isPending ? 'Signing out…' : 'Sign out now'}
			</button>
			{failed && (
				<p role="alert" className="m-0 mt-2 text-[var(--danger-text)] [overflow-wrap:anywhere]">
					{failed}
				</p>
			)}
		</div>
	);
}
