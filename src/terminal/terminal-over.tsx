// What happened to a terminal that has no process, and what to do about it:
// Ikenga restarted, it ended, it couldn't be started, it is gone.

import { RotateCcw } from 'lucide-react';
import type { ReactNode } from 'react';
import { usePaneStore } from '@/lib/panes/pane-store';
import { isRemoteWebSession } from '@/lib/transport';
import { onDay } from '@/lib/work-lists/words';
import { Notice, SmallButton } from '@/shell/changes/bits';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { chiEngineForWrap, engineName } from '@/shell/companion/seat-model';
import type { TerminalTab } from './session-store';

/** This run of Ikenga began, as near as the page can tell. */
const STARTED = Date.now();

const engineOf = (wrap: string | undefined = 'claude') =>
	engineName(chiEngineForWrap(wrap) ?? wrap);

export type Over =
	| { kind: 'restart' }
	| { kind: 'ended'; code: number | null }
	| { kind: 'missing'; program: string }
	| { kind: 'folder'; path: string }
	| { kind: 'failed'; why: string | null }
	| { kind: 'gone' };

/** `lost`: a process that went on without Ikenga couldn't be reached again. */
export function overOf(tab: TerminalTab, lost: boolean): Over | null {
	if (tab.waits) return { kind: 'restart' };
	if (lost) return { kind: 'gone' };
	const program = tab.spec.wrap ? (tab.spec.wrap.engine ?? 'claude') : (tab.spec.cmd[0] ?? '');
	const { startError } = tab;
	if (startError?.folder === 'missing') return { kind: 'folder', path: tab.spec.cwd };
	// What a shell answers when there is no such program, or the system does. It
	// says the same of a folder, so only where that was seen to be there.
	const missing =
		(tab.spec.wrap && tab.exitCode === 127) ||
		(startError?.folder === 'there' &&
			/not found|no such file|cannot find|os error 2\b/i.test(startError.why));
	if (missing) return { kind: 'missing', program };
	if (tab.status === 'error') {
		return tab.mode === 'persistent' && !startError
			? { kind: 'gone' }
			: { kind: 'failed', why: startError?.why ?? null };
	}
	return tab.status === 'exited' ? { kind: 'ended', code: tab.exitCode } : null;
}

/** "41 min", "2 h 5 min", "8 s". */
export function lasted(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s} s`;
	const min = Math.round(s / 60);
	if (min < 60) return `${min} min`;
	return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`;
}

/** "Finished normally today, 11:40, after 41 min." */
export function endedWords(tab: TerminalTab, now: number): string {
	const how =
		tab.exitCode === 0
			? 'Finished normally'
			: tab.exitCode === null
				? 'Ended'
				: `Ended with an error (code ${tab.exitCode})`;
	const when = tab.endedAt ? ` ${onDay(tab.endedAt, now)}` : '';
	const long = tab.endedAt && tab.startedAt ? `, after ${lasted(tab.endedAt - tab.startedAt)}` : '';
	return `${how}${when}${long}.`;
}

/** What it is called in a sentence: "@scout", "Codex", "bash". */
export function nameInWords(tab: TerminalTab, seat?: string | null): string {
	if (seat) return `@${seat}`;
	return tab.spec.wrap ? engineOf(tab.spec.wrap.engine) : tab.title;
}

export interface OverActions {
	/** Absent when there is no conversation to go on with. */
	resume?: () => void;
	/** Start it over, with nothing of the conversation. */
	fresh: () => void;
}

/** At the foot of a terminal that ended, whose text is still there. */
export function EndedBar({
	over,
	tab,
	name,
	resume,
	fresh,
}: OverActions & { over: Over; tab: TerminalTab; name: string }) {
	return (
		<div
			data-state="terminal-exited"
			className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1.5 border-t border-border bg-[var(--bg-surface)] px-3 py-2 text-[13px]"
		>
			<span role="status" className="mr-auto pr-2 text-muted-foreground">
				{over.kind === 'missing' ? (
					<>
						<code className="font-mono">{over.program}</code> isn’t installed on the computer this
						runs on, or isn’t where Ikenga looks.
					</>
				) : over.kind === 'gone' ? (
					`${name} can’t be reached any more. ${goneWords()}`
				) : (
					endedWords(tab, Date.now())
				)}
			</span>
			{over.kind === 'missing' && tab.spec.wrap && (
				<SetUp engine={engineOf(tab.spec.wrap.engine)} />
			)}
			{over.kind === 'gone' && isRemoteWebSession() && <LookAgain />}
			<Actions tab={tab} name={name} resume={resume} fresh={fresh} />
		</div>
	);
}

/** In a browser it may be the way there that failed. Starting it again would then
 *  make a second one; a reload finds the first (`toRestoredTab`). */
const goneWords = () =>
	isRemoteWebSession()
		? 'It ended, or the computer it runs on doesn’t answer. If it still runs there, reloading brings it back.'
		: 'It ended, or what kept it running was restarted.';

const LookAgain = () => (
	<PanelButton kind="outline" onClick={() => window.location.reload()}>
		Reload
	</PanelButton>
);

function Actions({ tab, name, resume, fresh }: OverActions & { tab: TerminalTab; name: string }) {
	if (!resume) {
		return (
			<SmallButton onClick={fresh}>
				{tab.spec.wrap ? `Start ${name} again` : 'Start again'}
			</SmallButton>
		);
	}
	return (
		<>
			<PanelButton kind="primary" onClick={resume}>
				Resume {name}
			</PanelButton>
			<SmallButton quiet onClick={fresh}>
				Start fresh
			</SmallButton>
		</>
	);
}

const SetUp = ({ engine }: { engine: string }) => (
	<PanelButton
		kind="primary"
		onClick={() => {
			const panes = usePaneStore.getState();
			panes.addTab(panes.focusedId, { kind: 'route', path: '/settings/engines' });
		}}
	>
		Set up {engine}
	</PanelButton>
);

/** In an empty pane: there is no text to show it with. */
export function OverNotice({
	over,
	tab,
	name,
	resume,
	fresh,
}: OverActions & { over: Over; tab: TerminalTab; name: string }) {
	const again = <Actions tab={tab} name={name} resume={resume} fresh={fresh} />;
	const knows = resume ? `${name} still knows the conversation.` : null;
	const engine = tab.spec.wrap ? engineOf(tab.spec.wrap.engine) : null;
	switch (over.kind) {
		case 'restart':
			return (
				<Box>
					<Notice
						kind="plain"
						icon={RotateCcw}
						title={`Ikenga started again ${onDay(STARTED, Date.now())}`}
						actions={again}
					>
						{resume
							? 'It stopped when Ikenga did, and still knows the conversation.'
							: 'It stopped when Ikenga did. There is no conversation to go back to, so it starts from the beginning.'}
					</Notice>
				</Box>
			);
		case 'ended':
			return (
				<Box>
					<Notice kind="plain" title={endedWords(tab, Date.now())} actions={again}>
						{knows ?? 'It starts again in the same folder.'}
					</Notice>
				</Box>
			);
		case 'missing':
			return (
				<Box>
					<Notice
						kind="danger"
						title={`Couldn’t start ${engine ?? over.program}`}
						actions={
							<>
								{engine && <SetUp engine={engine} />}
								<SmallButton onClick={resume ?? fresh}>Try again</SmallButton>
							</>
						}
					>
						<code className="font-mono">{over.program}</code> isn’t installed on the computer this
						runs on, or isn’t where Ikenga looks.
					</Notice>
				</Box>
			);
		case 'folder':
			return (
				<Box>
					<Notice
						kind="danger"
						title={`Couldn’t start ${name}: its folder isn’t there`}
						actions={<SmallButton onClick={resume ?? fresh}>Try again</SmallButton>}
					>
						<code className="font-mono [overflow-wrap:anywhere]">{over.path}</code> was moved or
						deleted, or is on a disk that isn’t connected.
					</Notice>
				</Box>
			);
		case 'failed':
			return (
				<Box>
					<Notice
						kind="danger"
						title={`Couldn’t start ${name}`}
						actions={
							<>
								<SmallButton onClick={resume ?? fresh}>Try again</SmallButton>
								{resume && (
									<SmallButton quiet onClick={fresh}>
										Start fresh
									</SmallButton>
								)}
							</>
						}
					>
						{over.why ?? 'It didn’t say why.'}
					</Notice>
				</Box>
			);
		case 'gone':
			return (
				<Box>
					<Notice
						kind="warn"
						title={`${name} can’t be reached any more`}
						actions={
							<>
								{isRemoteWebSession() && <LookAgain />}
								{again}
							</>
						}
					>
						{goneWords()} {knows}
					</Notice>
				</Box>
			);
	}
}

const Box = ({ children }: { children: ReactNode }) => (
	<div data-state="terminal-over" className="h-full w-full overflow-y-auto bg-background p-3">
		<div className="max-w-[640px]">{children}</div>
	</div>
);
