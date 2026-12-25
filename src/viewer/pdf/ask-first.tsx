// What a PDF needs a person for: its password, and a link out of it.

import { type FormEvent, useEffect, useId, useRef } from 'react';
import { PanelButton } from '@/components/ui/panel-button';
import { openExternalUrl } from '@/lib/transport/shims';
import { toast } from '@/lib/toast';
import { downloadLabel, useDownloadFile } from '../chrome/download-file';
import { basename } from '../lib/path';

/** The word goes to the reader of the file and nowhere else; it isn't kept. */
export function Password({
	path,
	wrong,
	onSay,
}: {
	path: string;
	wrong: boolean;
	onSay: (password: string) => void;
}) {
	const id = useId();
	const input = useRef<HTMLInputElement>(null);
	const { busy, run } = useDownloadFile(path);
	useEffect(() => input.current?.focus(), []);
	const submit = (e: FormEvent) => {
		e.preventDefault();
		const el = input.current;
		if (!el?.value) return;
		const said = el.value;
		el.value = '';
		onSay(said);
	};
	return (
		<section
			aria-label={basename(path)}
			data-file-problem="locked"
			className="flex h-full flex-col items-start justify-center gap-3 overflow-auto p-4"
		>
			<div className="flex max-w-prose flex-col gap-1">
				<h2 className="text-[13px] font-medium text-foreground">This file is locked with a password</h2>
				<p className="text-[13px] text-muted-foreground">Ikenga doesn’t keep it.</p>
			</div>
			<form onSubmit={submit} autoComplete="off" className="flex w-full flex-col gap-2">
				<label htmlFor={id} className="text-xs text-muted-foreground">
					Password
				</label>
				<input
					ref={input}
					id={id}
					type="password"
					autoComplete="off"
					data-1p-ignore=""
					data-lpignore="true"
					aria-invalid={wrong}
					aria-describedby={wrong ? `${id}-wrong` : undefined}
					className="h-8 w-full max-w-64 rounded-[var(--radius-sm)] border border-border bg-transparent px-2.5 text-[13px] outline-none focus:border-ring"
				/>
				{wrong && (
					<p id={`${id}-wrong`} role="alert" className="text-xs text-destructive">
						That isn’t its password.
					</p>
				)}
				<div className="flex flex-wrap items-center gap-2 pt-1">
					<PanelButton kind="outline" type="submit">
						Open
					</PanelButton>
					<PanelButton kind="quiet" type="button" aria-disabled={busy} onClick={() => void run()}>
						{downloadLabel()}
					</PanelButton>
				</div>
			</form>
		</section>
	);
}

/** What stands behind a link, before it is followed. */
export function LinkOut({ url, onDone }: { url: string; onDone: () => void }) {
	const open = useRef<HTMLButtonElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: each link asks anew
	useEffect(() => open.current?.focus(), [url]);
	const { protocol, host, pathname } = new URL(url);
	const mail = protocol === 'mailto:';
	return (
		<section
			aria-label="Link in this file"
			data-state="link-out"
			onKeyDown={(e) => {
				if (e.key !== 'Escape') return;
				e.stopPropagation();
				onDone();
			}}
			className="flex shrink-0 flex-col gap-2 border-t border-border bg-[var(--bg-surface)] px-3 py-2.5 text-[13px]"
		>
			<p>
				{mail ? 'This link writes an e-mail to ' : 'This link goes to '}
				<strong className="break-all font-medium">{mail ? decode(pathname) : host}</strong>
			</p>
			<p className="max-h-20 overflow-auto break-all text-xs text-muted-foreground">{url}</p>
			<div className="flex flex-wrap items-center gap-2">
				<PanelButton
					ref={open}
					kind="outline"
					onClick={() => {
						onDone();
						openExternalUrl(url).catch(() =>
							toast({ label: 'The link couldn’t be opened.', variant: 'error' })
						);
					}}
				>
					{mail ? 'Open in your mail app' : 'Open in your browser'}
				</PanelButton>
				<PanelButton kind="quiet" onClick={onDone}>
					Not now
				</PanelButton>
			</div>
		</section>
	);
}

function decode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}
