// One question before tabs close: edits that aren't saved, and agents and
// commands that are still running. Cancel changes nothing.

import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { byAPerson } from '@/lib/by-a-person';
import { type CloseAnswer, type CloseAsk, useCloseAsk } from '@/lib/panes/ask-close';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { useTerminalStore } from '@/terminal/session-store';
import { TerminalGlyph, useTerminalName } from './unseen-terminals';

export function ClosingDialog() {
	const ask = useCloseAsk((s) => s.ask);
	const reply = useCloseAsk((s) => s.reply);
	useEffect(() => {
		useCloseAsk.setState((s) => ({ hosts: s.hosts + 1 }));
		return () => {
			// Taken away with a question up: the answer is no.
			useCloseAsk.getState().reply(null);
			useCloseAsk.setState((s) => ({ hosts: s.hosts - 1 }));
		};
	}, []);
	return (
		<Dialog open={ask !== null} onOpenChange={(open) => !open && reply(null)}>
			{ask && <Question ask={ask} reply={reply} />}
		</Dialog>
	);
}

function Question({ ask, reply }: { ask: CloseAsk; reply: (a: CloseAnswer | null) => void }) {
	const nameOf = useTerminalName();
	const terminals = useTerminalStore((s) => s.tabs);
	const first = useRef<HTMLButtonElement>(null);
	const { unsaved, running, problems } = ask;
	const both = unsaved.length > 0 && running.length > 0;
	const [files, setFiles] = useState<CloseAnswer['unsaved']>('save');
	const [left, setLeft] = useState<CloseAnswer['running']>('keep');

	const answer = (a: Partial<CloseAnswer>) => reply({ unsaved: 'save', running: 'keep', ...a });
	/** Ending and discarding can't be taken back, so only a person may. */
	const asPerson = (fn: () => void) => (e: MouseEvent) => byAPerson(e) && fn();

	const only = running.length === 1 && !both ? nameOf(running[0] ?? '') : null;
	const title = both
		? `Close ${ask.tabs} tabs?`
		: running.length > 0
			? only
				? `${only} is still running`
				: `${running.length} of these are still running`
			: unsaved.length === 1
				? `Save ${unsaved[0]} before closing?`
				: `Save ${unsaved.length} files before closing?`;

	return (
		<DialogContent
			showCloseButton={false}
			onOpenAutoFocus={(e) => {
				e.preventDefault();
				first.current?.focus();
			}}
			className="max-w-[520px] gap-0 overflow-hidden rounded-[var(--radius-xl)] border-[var(--edge)] bg-[var(--bg-surface)] p-0 sm:max-w-[520px]"
		>
			<DialogTitle className="px-5 pt-5 text-xl font-medium leading-tight text-foreground [font-family:var(--font-display)] [overflow-wrap:anywhere]">
				{title}
			</DialogTitle>
			<DialogDescription asChild>
				<div className="flex max-h-[50vh] flex-col gap-3 overflow-y-auto px-5 pb-4 pt-3 text-[13px] text-foreground">
					{problems.length > 0 && (
						<div role="alert" className="flex flex-col gap-1 text-[var(--danger-text)]">
							<p>Nothing was closed. This couldn’t be saved:</p>
							{problems.map((p) => (
								<p key={p.name} className="[overflow-wrap:anywhere]">
									{p.name}: {p.why}
								</p>
							))}
						</div>
					)}
					{running.length > 0 && (
						<Part head={both ? `Still running, ${running.length}` : null}>
							{!only && (
								<ul className="flex flex-col gap-1">
									{running.map((id) => {
										const tab = terminals.find((t) => t.id === id);
										return (
											<li key={id} className="flex items-center gap-2">
												{tab && <TerminalGlyph tab={tab} />}
												<span className="min-w-0 truncate">{nameOf(id)}</span>
											</li>
										);
									})}
								</ul>
							)}
							{both ? (
								<Choice
									name="running"
									value={left}
									onChange={setLeft}
									options={[
										['keep', only || running.length === 1 ? 'Keep it running' : 'Keep them running'],
										['end', running.length === 1 ? 'End it' : 'End them'],
									]}
								/>
							) : null}
							<p className="text-muted-foreground">
								{running.length === 1 ? 'Kept running, it is' : 'Kept running, they are'} under
								“Running, not open here” in the + menu and the status bar.
							</p>
						</Part>
					)}
					{unsaved.length > 0 && (
						<Part head={both ? `Not saved, ${unsaved.length}` : null}>
							{(both || unsaved.length > 1) && (
								<ul className="flex flex-col gap-1">
									{unsaved.map((name, i) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: two folders can hold one name
										<li key={`${i}-${name}`} className="truncate">
											{name}
										</li>
									))}
								</ul>
							)}
							{both ? (
								<Choice
									name="unsaved"
									value={files}
									onChange={setFiles}
									options={[
										['save', 'Save'],
										['discard', 'Discard the changes'],
									]}
								/>
							) : (
								<p className="text-muted-foreground">
									{unsaved.length === 1
										? 'It has changes that aren’t on disk yet.'
										: 'They have changes that aren’t on disk yet.'}
								</p>
							)}
						</Part>
					)}
				</div>
			</DialogDescription>
			<div className="flex flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
				{both ? (
					<>
						<PanelButton kind="outline" onClick={() => reply(null)}>
							Cancel
						</PanelButton>
						<PanelButton
							ref={first}
							kind={left === 'end' || files === 'discard' ? 'danger' : 'primary'}
							onClick={(e) => {
								if ((left === 'end' || files === 'discard') && !byAPerson(e)) return;
								reply({ unsaved: files, running: left });
							}}
						>
							Close {ask.tabs} tabs
						</PanelButton>
					</>
				) : running.length > 0 ? (
					<>
						<PanelButton kind="danger" onClick={asPerson(() => answer({ running: 'end' }))}>
							{running.length === 1 ? 'End it' : 'End them'}
						</PanelButton>
						<PanelButton kind="outline" onClick={() => reply(null)}>
							Cancel
						</PanelButton>
						<PanelButton ref={first} kind="primary" onClick={() => answer({})}>
							{running.length === 1 ? 'Keep it running' : 'Keep them running'}
						</PanelButton>
					</>
				) : (
					<>
						<PanelButton kind="danger" onClick={asPerson(() => answer({ unsaved: 'discard' }))}>
							Discard
						</PanelButton>
						<PanelButton kind="outline" onClick={() => reply(null)}>
							Keep editing
						</PanelButton>
						<PanelButton ref={first} kind="primary" onClick={() => answer({})}>
							{unsaved.length === 1 ? 'Save' : 'Save all'}
						</PanelButton>
					</>
				)}
			</div>
		</DialogContent>
	);
}

function Part({ head, children }: { head: string | null; children: ReactNode }) {
	return (
		<section className="flex flex-col gap-2">
			{head && <h3 className="text-xs font-semibold text-muted-foreground">{head}</h3>}
			{children}
		</section>
	);
}

function Choice<T extends string>({
	name,
	value,
	onChange,
	options,
}: {
	name: string;
	value: T;
	onChange: (v: T) => void;
	options: readonly (readonly [T, string])[];
}) {
	return (
		<div role="radiogroup" className="flex flex-wrap gap-x-4 gap-y-1">
			{options.map(([v, label]) => (
				<label key={v} className="flex items-center gap-2">
					<input
						type="radio"
						name={`closing-${name}`}
						checked={value === v}
						onChange={() => onChange(v)}
						className="accent-[var(--primary)]"
					/>
					{label}
				</label>
			))}
		</div>
	);
}
