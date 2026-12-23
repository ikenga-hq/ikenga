// What the pages opened outside the app are made of: signing in, an access
// token, an invitation, pairing, and "you no longer have access".
//
// Only looks, in one place. The sign-in page draws with this before anything
// may talk to the server, so nothing here may import code that does.

import { LoaderCircle } from 'lucide-react';
import {
	type ComponentProps,
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useRef,
	useState,
} from 'react';
import { createPortal } from 'react-dom';

import { cn } from '@/components/ui/utils';
import { COVER, useCoverContainer, useCoverFocus } from '@/lib/cover';
import { D05_FOCUS } from '@/shell/people/focus';

import { PanelButton } from './panel-button';

/** The server, as these pages can name it. */
export function hostName(): string {
	return typeof window === 'undefined' ? 'this server' : window.location.hostname;
}

type PageProps = {
	/** Names the page for tests and `iyke`. */
	state: string;
	title: string;
	/** Under the title. */
	lede?: ReactNode;
	children?: ReactNode;
} & Omit<ComponentProps<'main'>, 'title'>;

/** One narrow column in the middle of the window, or down a phone. */
export function OutsidePage({ state, title, lede, children, className, ...rest }: PageProps) {
	return (
		<main
			{...rest}
			data-state={state}
			className={cn(
				D05_FOCUS,
				'flex min-h-dvh w-full bg-[var(--bg-base)] px-4 py-8 text-[13px] leading-relaxed text-foreground sm:p-8',
				className
			)}
		>
			<div className="m-auto flex w-full max-w-[390px] flex-col gap-4 [overflow-wrap:anywhere]">
				<div className="flex flex-col gap-2">
					<p className="m-0 text-muted-foreground">Ikenga on {hostName()}</p>
					<h1
						className="m-0 text-[28px] font-medium leading-tight tracking-tight"
						style={{ fontFamily: 'var(--font-display)' }}
					>
						{title}
					</h1>
					{lede && <div className="pt-1 text-muted-foreground">{lede}</div>}
				</div>
				{children}
			</div>
		</main>
	);
}

/** The same page over the whole window, with whatever was there out of reach.
 *  `first` has focus when it opens; without one, the first control does. */
export function CoverPage({
	first,
	...page
}: PageProps & { first?: RefObject<HTMLElement | null> }) {
	const container = useCoverContainer(COVER.page, 'data-page-cover');
	const none = useRef<HTMLElement | null>(null);
	useCoverFocus(container, first ?? none);
	if (!container) return null;
	return createPortal(
		<OutsidePage
			{...page}
			// An open dialog underneath turns the mouse off for the whole page.
			className="pointer-events-auto fixed inset-0 z-[2147482000] min-h-0 overflow-y-auto"
		/>,
		container
	);
}

/** Said when it appears, by a screen reader too. */
export function Problem({ id, children }: { id?: string; children: ReactNode }) {
	return (
		<p id={id} role="alert" className="m-0 text-xs text-[var(--danger-text)]">
			{children}
		</p>
	);
}

/** A labelled field, with what is wrong with it right under it. A new problem
 *  brings the cursor there. */
export function Field({
	label,
	hint,
	problem,
	className,
	ref,
	...input
}: { label: string; hint?: string; problem?: ReactNode } & ComponentProps<'input'>) {
	const id = useId();
	const own = useRef<HTMLInputElement | null>(null);
	useEffect(() => {
		if (problem) own.current?.focus();
	}, [problem]);
	const about = [problem ? `${id}-problem` : null, hint ? `${id}-hint` : null].filter(Boolean);
	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={id} className="font-medium">
				{label}
			</label>
			<input
				spellCheck={false}
				autoCapitalize="none"
				{...input}
				ref={(el) => {
					own.current = el;
					if (typeof ref === 'function') ref(el);
					else if (ref) ref.current = el;
				}}
				id={id}
				aria-invalid={problem ? true : undefined}
				aria-describedby={about.join(' ') || undefined}
				className={cn(
					// 16 px on a phone: a smaller field makes iOS zoom the page in.
					'h-10 w-full rounded-[var(--radius-md)] border bg-[var(--bg-sunken)] px-3 text-base text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60 sm:h-8 sm:px-2.5 sm:text-[13px]',
					problem ? 'border-[var(--danger-mark)]' : 'border-[var(--edge)]',
					className
				)}
			/>
			{problem && <Problem id={`${id}-problem`}>{problem}</Problem>}
			{hint && (
				<p id={`${id}-hint`} className="m-0 text-xs text-muted-foreground">
					{hint}
				</p>
			)}
		</div>
	);
}

/** A button as wide as the page. */
export function WideButton({ className: _, ...rest }: ComponentProps<typeof PanelButton>) {
	return (
		<div className="grid [&>button]:h-10 [&>button]:justify-center sm:[&>button]:h-8">
			<PanelButton {...rest} />
		</div>
	);
}

/** Something is under way. */
export function Working({ children }: { children: ReactNode }) {
	return (
		<p role="status" className="m-0 flex items-center gap-2">
			<LoaderCircle
				aria-hidden
				className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
			/>
			<span>{children}</span>
		</p>
	);
}

/** Milliseconds left until `until`, or 0. */
export function useWait(until: number | null): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (until === null) return;
		setNow(Date.now());
		const timer = setInterval(() => {
			setNow(Date.now());
			if (Date.now() >= until) clearInterval(timer);
		}, 500);
		return () => clearInterval(timer);
	}, [until]);
	return until === null ? 0 : Math.max(0, until - now);
}
