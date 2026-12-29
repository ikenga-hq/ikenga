// The parts of Settings › Access that a computer of one's own and a server with
// accounts share: the AI accounts, and when keys were used.

import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { Button } from '@/components/ui/button';
import { accessKeyLog, parseAccessError } from '@/lib/access/client';
import { type DetectedAgent, detectAgents } from '@/lib/tauri-cmd';
import { type AuditRow, whenLabel } from '@/shell/people/audit-model';
import { inWords } from '@/shell/people/audit-words';
import { LINK_BUTTON, whyFailed } from '@/shell/people/parts';
import {
	errorText,
	SettingsCard,
	SettingsEmpty,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';
import type { Names } from './access-model';

const NEWEST = 8;

/** The newest entries about keys, and when each key was last given out. */
export const useKeyLog = () =>
	useQuery({
		queryKey: ['settings', 'access', 'log'],
		queryFn: () => accessKeyLog(undefined, NEWEST),
		staleTime: 15_000,
	});

export function Accounts({ here = 'on this computer' }: { here?: string }) {
	const engines = useQuery<DetectedAgent[]>({
		// The one Services reads too.
		queryKey: ['settings', 'agent', 'detect'],
		queryFn: detectAgents,
		refetchOnWindowFocus: false,
	});
	return (
		<SettingsCard
			title="AI accounts"
			desc="Each engine signs in by itself, as you."
			aside={
				<Button asChild variant="ghost" size="sm">
					<Link to="/settings/engines">Open Engines</Link>
				</Button>
			}
		>
			{engines.isLoading && <SettingsLoading label="Looking for engines…" />}
			{engines.isError && (
				<SettingsFailed
					what="Couldn’t look for engines"
					why={errorText(engines.error)}
					onRetry={() => void engines.refetch()}
				/>
			)}
			{engines.data?.length === 0 && <SettingsEmpty title={`No engines found ${here}`} />}
			{engines.data?.map((e) => (
				<SettingsRow key={e.id} label={e.display} desc={accountWords(e)}>
					{e.unavailable || e.authed === null ? (
						<State tone="quiet">Can’t tell</State>
					) : e.authed ? (
						<State tone="live">Signed in</State>
					) : (
						<State tone="needs">Not signed in</State>
					)}
				</SettingsRow>
			))}
		</SettingsCard>
	);
}

function accountWords(e: DetectedAgent): string {
	if (e.unavailable) return `Couldn’t be checked: ${e.unavailable.reason}`;
	if (e.authed === true) return 'Every agent on this engine uses this sign-in.';
	return e.auth_hint ?? 'Ikenga can’t see whether anyone is signed in.';
}

/** On a page about one service, where the newest few entries may be about
 *  others. */
export function LogLink() {
	return (
		<div>
			<Link to="/settings/audit" search={{ kind: 'keys' }} className={LINK_BUTTON}>
				See when keys were used, in the audit log
			</Link>
		</div>
	);
}

export function KeyLog({
	log,
	names,
	empty = 'Each time a key is used, saved or removed in this app, it shows here.',
}: {
	log: {
		data?: { rows: unknown[] };
		isError: boolean;
		error: unknown;
		refetch: () => unknown;
	};
	names: Names;
	empty?: string;
}) {
	const rows = (log.data?.rows ?? []) as AuditRow[];
	const now = Date.now();
	return (
		<SettingsCard
			title="When keys were used"
			anchor="access-log"
			desc="Uses close together are one entry. A key’s value is never in the log."
			aside={
				<Button asChild variant="ghost" size="sm">
					<Link to="/settings/audit" search={{ kind: 'keys' }}>
						See all in the audit log
					</Link>
				</Button>
			}
		>
			{log.isError ? (
				<SettingsFailed
					what="Couldn’t read when keys were used"
					why={whyFailed(parseAccessError(log.error))}
					onRetry={() => void log.refetch()}
				/>
			) : !log.data ? (
				<SettingsLoading label="Reading the log…" />
			) : rows.length === 0 ? (
				<SettingsEmpty title="Nothing recorded yet">{empty}</SettingsEmpty>
			) : (
				rows.map((r) => {
					const { what, about } = inWords(r);
					return (
						<SettingsRow
							key={r.seq}
							label={what}
							desc={about ? (names.pkg(about) ?? about) : undefined}
						>
							<time
								dateTime={new Date(r.atMs).toISOString()}
								className="text-xs text-muted-foreground"
							>
								{whenLabel(r.atMs, now)}
							</time>
						</SettingsRow>
					);
				})
			)}
		</SettingsCard>
	);
}
