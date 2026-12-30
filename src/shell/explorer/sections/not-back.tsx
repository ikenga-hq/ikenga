// "2 sessions didn't come back": agents that were running when Ikenga last closed.
// Going on costs, so it is a person's to say, and they start one after the other.

import { useState } from 'react';
import { create } from 'zustand';
import { PanelButton } from '@/components/ui/panel-button';
import { personOnly } from '@/lib/person-only';
import {
	bringBack,
	canResumeTab,
	didntComeBack,
	type TerminalTab,
	useTerminalStore,
} from '@/terminal/session-store';
import { OUT_OF_REACH, useOutOfReach } from '@/lib/transport/out-of-reach';
import { useClaudeTerminalsAsk } from '@/terminal/claude-asks';
import { asksNothing } from '@/terminal/claude-wrap';
import { StateMark } from '@/shell/notifications/needs-you-row';

/** Not offered again before the next start. */
const useDismissed = create<{ ids: ReadonlySet<string> }>(() => ({ ids: new Set() }));

const NAMES = 3;

function namesOf(names: readonly string[]): string {
	const some = names.slice(0, NAMES);
	const rest = names.length - some.length;
	if (rest > 0) return `${some.join(', ')} and ${rest} more`;
	const last = some.pop();
	return some.length > 0 ? `${some.join(', ')} and ${last}` : (last ?? '');
}

function freshWords(names: string[], all: boolean): string {
	const who = all ? (names.length === 1 ? 'It' : 'They') : namesOf(names);
	return `${who} ${names.length === 1 ? 'has' : 'have'} no conversation to go on with and would start fresh.`;
}

function silentWords(names: string[], all: boolean): string {
	const who = all ? (names.length === 1 ? 'It' : 'They') : namesOf(names);
	return `${who} ${names.length === 1 ? 'works' : 'work'} without asking.`;
}

export function NotBack({
	tabs,
	nameOf,
}: {
	tabs: readonly TerminalTab[];
	nameOf: (tab: TerminalTab) => string;
}) {
	const settled = useTerminalStore((s) => s.settled);
	const outOfReach = useOutOfReach() !== null;
	const { data: asks } = useClaudeTerminalsAsk();
	const dismissed = useDismissed((s) => s.ids);
	const [starting, setStarting] = useState<{ name: string; n: number; of: number } | null>(null);
	const away = tabs.filter((t) => didntComeBack(t) && !dismissed.has(t.id));
	const lost = away.filter((t) => t.startError?.folder === 'missing');
	const able = away.filter((t) => t.startError?.folder !== 'missing');

	if (starting) {
		return (
			<p role="status" className="m-0 px-2.5 py-2 text-[13px] text-muted-foreground">
				Starting {starting.name}, {starting.n} of {starting.of}…
			</p>
		);
	}
	if (!settled || away.length === 0) return null;

	const start = async () => {
		for (const [i, tab] of able.entries()) {
			setStarting({ name: nameOf(tab), n: i + 1, of: able.length });
			await bringBack(tab.id);
		}
		setStarting(null);
	};
	const fresh = able.filter((t) => !canResumeTab(t));
	// As they would start now, not as they were started. Not known: nothing is said.
	const silent = able.filter((t) => t.spec.wrap && asksNothing({ ...t.spec.wrap, asks: asks ?? true }));
	const one = away.length === 1;
	return (
		<section
			aria-label="Sessions that didn’t come back"
			className="flex items-start gap-2 px-2.5 py-2 text-[13px]"
		>
			<span aria-hidden className="mt-1 flex shrink-0">
				<StateMark kind="failed" />
			</span>
			<div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
				<div className="[overflow-wrap:anywhere]">
					<p role="status" className="m-0 font-medium text-foreground">
						{one ? '1 session didn’t come back' : `${away.length} sessions didn’t come back`}
					</p>
					<p className="m-0 text-xs text-muted-foreground">
						{namesOf(away.map(nameOf))} {one ? 'was' : 'were'} open before the restart.
						{fresh.length > 0 && ` ${freshWords(fresh.map(nameOf), fresh.length === away.length)}`}
						{silent.length > 0 &&
							` ${silentWords(silent.map(nameOf), silent.length === away.length)}`}
						{lost.length > 0 && ` The folder of ${namesOf(lost.map(nameOf))} isn’t there any more.`}
					</p>
				</div>
				<div className="flex flex-wrap gap-1.5">
					{able.length > 0 && (
						<PanelButton
							{...personOnly}
							kind="outline"
							aria-disabled={outOfReach || undefined}
							title={outOfReach ? OUT_OF_REACH : undefined}
							onClick={() => !outOfReach && void start()}
						>
							{able.length === 1 ? 'Bring it back' : 'Bring them back'}
						</PanelButton>
					)}
					<PanelButton
						kind="quiet"
						onClick={() =>
							useDismissed.setState((s) => ({ ids: new Set([...s.ids, ...away.map((t) => t.id)]) }))
						}
					>
						Dismiss
					</PanelButton>
				</div>
			</div>
		</section>
	);
}
