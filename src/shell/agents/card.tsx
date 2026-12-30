// The agents on the Access page, each with the way to its own page.

import { Link } from '@tanstack/react-router';
import { useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { refusal } from '@/lib/ai-accounts';
import { LINK_BUTTON } from '@/shell/people/parts';
import {
	SettingsCard,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';

import { useKnownAgents } from './known';

const FIRST = 8;

export function AgentsCard() {
	const { agents, server, error, pending, retry } = useKnownAgents();
	const [all, setAll] = useState(false);
	// Stopped ones are never behind "Show all".
	const sorted = [...(agents ?? [])].sort((a, b) => Number(!!b.stopped) - Number(!!a.stopped));
	const stopped = sorted.filter((a) => a.stopped).length;
	const shown = all ? sorted : sorted.slice(0, Math.max(FIRST, stopped));
	return (
		<SettingsCard
			title="Agents"
			anchor="access-agents"
			desc={
				server
					? 'Open one to see all it can use, or to stop it.'
					: 'Open one to see what it can use and what it spends.'
			}
		>
			{!agents ? (
				pending ? (
					<SettingsLoading label="Reading which agents there are…" />
				) : (
					<SettingsFailed
						what="Couldn’t read which agents there are"
						why={refusal(error).message}
						onRetry={retry}
					/>
				)
			) : (
				<>
					{shown.map((a) => (
						<SettingsRow
							key={a.id}
							label={a.name}
							desc={!server ? undefined : a.mine ? 'Works for you' : `Works for ${a.person}`}
						>
							<div className="flex flex-wrap items-center gap-3">
								{a.stopped && <State tone="failed">All access stopped</State>}
								<Link
									to="/settings/access"
									search={{ agent: a.id }}
									className={LINK_BUTTON}
									aria-label={`Open ${a.name}${a.mine ? '' : ` of ${a.person}`}`}
								>
									Open
								</Link>
							</div>
						</SettingsRow>
					))}
					{shown.length < sorted.length && (
						<div className="px-4 py-2">
							<PanelButton kind="quiet" className="-ml-3" onClick={() => setAll(true)}>
								Show all {sorted.length}
							</PanelButton>
						</div>
					)}
					{sorted.length === 0 && (
						<SettingsRow
							label="No agents yet"
							desc={
								server
									? 'One shows here once it has run, or was given something.'
									: 'One shows here once it has run.'
							}
						/>
					)}
				</>
			)}
		</SettingsCard>
	);
}
