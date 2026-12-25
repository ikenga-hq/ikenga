// A PDF that is locked asks for its password in its own place.

import { type FormEvent, useEffect, useId, useRef } from 'react';
import { PanelButton } from '@/components/ui/panel-button';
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
				<h2 className="text-[13px] font-medium text-foreground">
					This file is locked with a password
				</h2>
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
