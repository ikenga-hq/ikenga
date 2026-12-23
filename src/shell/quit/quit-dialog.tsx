// The question before Ikenga goes: what is still running, what isn't saved,
// and what becomes of each. Cancel changes nothing, and is what Enter presses.

import { Clock3, MessageSquare, Play } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { personOnly } from '@/lib/person-only';
import type { AtWork, Kind } from '@/lib/quit/look';
import { type LeaveAnswer, type LeaveAsk, onAsked, useLeaveAsk } from '@/lib/quit/quit';
import { QUIT_ASK } from '@/lib/tauri-cmd';
import { isTauri, listen } from '@/lib/transport';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { TerminalGlyph } from '@/shell/panes/unseen-terminals';
import { useAppLockStore } from '@/shell/people/app-lock-store';
import { useTerminalStore } from '@/terminal/session-store';

export function QuitDialog() {
	const ask = useLeaveAsk((s) => s.ask);
	const reply = useLeaveAsk((s) => s.reply);
	const saving = useLeaveAsk((s) => s.saving);
	const cancel = useLeaveAsk((s) => s.cancel);
	useEffect(() => {
		useLeaveAsk.setState((s) => ({ hosts: s.hosts + 1 }));
		// While Ikenga is locked nothing here may be read, nor any name in it.
		const locked = () => useAppLockStore.getState().status?.locked === true;
		const off = isTauri()
			? listen<number>(QUIT_ASK, (e) => void onAsked(e.payload, !locked())).catch(() => null)
			: null;
		return () => {
			void off?.then((stop) => stop?.());
			useLeaveAsk.getState().reply(null);
			useLeaveAsk.getState().cancel();
			useLeaveAsk.setState((s) => ({ hosts: s.hosts - 1 }));
		};
	}, []);
	return (
		<Dialog
			open={ask !== null || saving !== null}
			onOpenChange={(open) => !open && (ask ? reply(null) : cancel())}
		>
			{ask ? (
				<Question ask={ask} reply={reply} />
			) : (
				saving && <Saving names={saving} cancel={cancel} />
			)}
		</Dialog>
	);
}

const BOX =
	'max-w-[520px] gap-0 overflow-hidden rounded-[var(--radius-xl)] border-[var(--edge)] bg-[var(--bg-surface)] p-0 sm:max-w-[520px]';
const TITLE =
	'px-5 pt-5 text-xl font-medium leading-tight text-foreground [font-family:var(--font-display)] [overflow-wrap:anywhere]';

/** In place of the question while it saves: a drive may take its time. */
function Saving({ names, cancel }: { names: string[]; cancel: () => void }) {
	return (
		<DialogContent showCloseButton={false} className={BOX}>
			<DialogTitle className={TITLE}>
				Saving {names.length === 1 ? names[0] : count(names.length, 'file')}…
			</DialogTitle>
			<DialogDescription className="px-5 pb-4 pt-3 text-[13px] text-foreground">
				Ikenga goes once that is done.
			</DialogDescription>
			<div className="flex justify-end border-t border-border px-5 py-3">
				<PanelButton kind="primary" onClick={cancel}>
					Cancel
				</PanelButton>
			</div>
		</DialogContent>
	);
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function titleOf({ how, around: { running, unsaved }, problems }: LeaveAsk): string {
	const verb = how === 'restart' ? 'Restart' : 'Quit';
	if (problems.length > 0) return `${verb} without saving?`;
	if (running.length === 0 && unsaved.length > 0) {
		return `Save ${unsaved.length === 1 ? unsaved[0] : count(unsaved.length, 'file')} before ${
			how === 'restart' ? 'restarting' : 'quitting'
		}?`;
	}
	return `${verb} Ikenga?`;
}

/** What becomes of each kind. Only what is so. */
const AFTER: Readonly<Record<Kind, (list: AtWork[]) => string>> = {
	terminal: (list) => {
		const one = list.length === 1;
		const tabs = list.filter((t) => t.shown).length;
		const again =
			tabs === 0
				? ''
				: tabs < list.length
					? ' Those with a tab can be started again there.'
					: one
						? ' Its tab stays, and you can start it again there.'
						: ' Their tabs stay, and you can start them again there.';
		const goesOn = list.some((t) => t.shown && t.continues)
			? ' An agent’s conversation can go on from where it was.'
			: '';
		return `${one ? 'It stops.' : 'They stop.'}${again}${goesOn}`;
	},
	conversation: () => 'What is being written stops. The conversation stays.',
	run: (list) => (list.length === 1 ? 'It stops unfinished.' : 'They stop unfinished.'),
	schedule: (list) =>
		`${list.length === 1 ? 'It stops unfinished, and runs' : 'They stop unfinished, and run'} again at the next set time that Ikenga is open.`,
};

/** An editor keeps its draft through a restart, unless it couldn't. */
function afterFiles(unsaved: string[], lost: string[]): string {
	if (lost.length === unsaved.length) return 'Without saving, these changes are lost.';
	const kept =
		unsaved.length === 1
			? 'Without saving, your changes stay as a draft, and are there when you open the file again.'
			: 'Without saving, your changes stay as drafts, and are there when you open the files again.';
	return lost.length === 0 ? kept : `${kept} Not those in ${lost.join(', ')}: they are lost.`;
}

const HEAD: Readonly<Record<Kind, (n: number) => string>> = {
	terminal: (n) => count(n, 'terminal at work', 'terminals at work'),
	conversation: (n) => count(n, 'conversation at work', 'conversations at work'),
	run: (n) => count(n, 'run in progress', 'runs in progress'),
	schedule: (n) => count(n, 'automation in progress', 'automations in progress'),
};

const KINDS = ['terminal', 'conversation', 'run', 'schedule'] as const;
const ICON = { conversation: MessageSquare, run: Play, schedule: Clock3 };

function Question({ ask, reply }: { ask: LeaveAsk; reply: (a: LeaveAnswer) => void }) {
	const { how, around, problems, more } = ask;
	const { running, unsaved, lost, unsure } = around;
	const cancel = useRef<HTMLButtonElement>(null);
	const verb = how === 'restart' ? 'Restart' : 'Quit';
	// It may be another question than the one the keyboard was in.
	// biome-ignore lint/correctness/useExhaustiveDependencies: on each question
	useEffect(() => cancel.current?.focus(), [ask]);
	return (
		<DialogContent
			showCloseButton={false}
			onOpenAutoFocus={(e) => {
				e.preventDefault();
				cancel.current?.focus();
			}}
			className={BOX}
		>
			<DialogTitle className={TITLE}>{titleOf(ask)}</DialogTitle>
			<DialogDescription asChild>
				<div className="flex max-h-[50vh] flex-col gap-4 overflow-y-auto px-5 pb-4 pt-3 text-[13px] text-foreground">
					{problems.length > 0 && (
						<div role="alert" className="flex flex-col gap-1 text-[var(--danger-text)]">
							<p>Nothing was ended. This couldn’t be saved:</p>
							{problems.map((p, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: two folders can hold one name
								<p key={`${i}-${p.name}`} className="[overflow-wrap:anywhere]">
									{p.name}: {p.why}
								</p>
							))}
						</div>
					)}
					{more && <p role="status">Something started or changed since you answered.</p>}
					{KINDS.map((kind) => {
						const list = running.filter((r) => r.kind === kind);
						return (
							list.length > 0 && (
								<Part key={kind} head={HEAD[kind](list.length)} after={AFTER[kind](list)}>
									{list.map((r) => (
										<li key={r.key} className="flex items-center gap-2">
											<Glyph of={r} />
											<span className="min-w-0 truncate">{r.name}</span>
										</li>
									))}
								</Part>
							)
						);
					})}
					{unsaved.length > 0 && (
						<Part
							head={count(unsaved.length, 'file not saved', 'files not saved')}
							after={afterFiles(unsaved, lost)}
						>
							{unsaved.map((name, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: two folders can hold one name
								<li key={`${i}-${name}`} className="truncate">
									{name}
								</li>
							))}
						</Part>
					)}
					{unsure && (
						<p className="text-muted-foreground">
							Ikenga couldn’t check everything, so there may be more.
						</p>
					)}
				</div>
			</DialogDescription>
			<div className="flex flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
				<PanelButton kind="danger" {...personOnly} onClick={() => reply('leave')}>
					{unsaved.length > 0 ? `${verb} without saving` : verb}
				</PanelButton>
				{unsaved.length > 0 && (
					<PanelButton
						kind={running.length > 0 ? 'danger' : 'outline'}
						{...personOnly}
						onClick={() => reply('save')}
					>
						Save and {verb.toLowerCase()}
					</PanelButton>
				)}
				<PanelButton ref={cancel} kind="primary" onClick={() => reply(null)}>
					Cancel
				</PanelButton>
			</div>
		</DialogContent>
	);
}

function Glyph({ of }: { of: AtWork }) {
	const tab = useTerminalStore((s) => s.tabs.find((t) => t.id === of.tabId));
	if (tab) return <TerminalGlyph tab={tab} />;
	const Icon = of.kind === 'terminal' ? Play : ICON[of.kind];
	return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

function Part({ head, after, children }: { head: string; after: string; children: ReactNode }) {
	return (
		<section className="flex flex-col gap-1.5">
			<h3 className="text-xs font-semibold text-muted-foreground">{head}</h3>
			<ul className="flex flex-col gap-1">{children}</ul>
			<p className="text-muted-foreground">{after}</p>
		</section>
	);
}
