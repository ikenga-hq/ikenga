// The last few answers to agents' requests: the audit log, permissions only.

import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { accessAuditList, accessStatus, parseAccessError } from '@/lib/access/client';
import { queryClient } from '@/lib/query-client';
import {
	type AuditPage,
	type AuditRow,
	actionLabel,
	auditReadReason,
	deviceLabel,
	targetLabel,
	whenLabel,
	whoLabel,
} from '@/shell/people/audit-model';
import {
	SettingsCard,
	SettingsEmpty,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
	State,
} from '@/shell/settings/section';

const SHOWN = 5;
const KEY = ['settings', 'permissions', 'answers'] as const;

/** Rows about a request: answered, or refused. */
const isAnswer = (r: AuditRow) =>
	r.kind === 'permission.decided' || r.kind === 'permission.refused';

export const refreshRecentAnswers = () => queryClient.invalidateQueries({ queryKey: KEY });

export function RecentAnswers() {
	const answers = useQuery({
		queryKey: KEY,
		retry: false,
		refetchInterval: 15_000,
		queryFn: async () => {
			const status = await accessStatus();
			const reason = auditReadReason(status ?? null);
			if (reason) return { reason, rows: [] as AuditRow[] };
			const page = (await accessAuditList(
				{ category: 'permission' },
				undefined,
				50
			)) as unknown as AuditPage;
			return { reason: null, rows: page.rows.filter(isAnswer).slice(0, SHOWN) };
		},
	});
	const now = Date.now();
	return (
		<SettingsCard
			title="Your last answers"
			anchor="answers"
			aside={
				<Link
					to="/settings/audit"
					search={{ kind: 'permission' }}
					className="text-foreground underline underline-offset-2"
				>
					See all in the audit log
				</Link>
			}
		>
			{answers.isLoading && <SettingsLoading label="Reading your answers…" />}
			{answers.isError && (
				<SettingsFailed
					what="Couldn’t read your answers"
					why={parseAccessError(answers.error).message}
					onRetry={() => void answers.refetch()}
				/>
			)}
			{answers.data?.reason && <SettingsEmpty title={answers.data.reason} />}
			{answers.data && !answers.data.reason && answers.data.rows.length === 0 && (
				<SettingsEmpty title="No answers yet">
					What you allow or deny shows here, with who answered and where.
				</SettingsEmpty>
			)}
			{answers.data?.rows.map((r) => {
				const allowed = r.kind === 'permission.decided' && r.detail?.decision !== 'deny';
				return (
					<SettingsRow
						key={r.seq}
						label={targetLabel(r)}
						desc={`${whoLabel(r)} · ${deviceLabel(r)} · ${whenLabel(r.atMs, now)}`}
					>
						<State tone={allowed ? 'live' : 'quiet'}>{actionLabel(r)}</State>
					</SettingsRow>
				);
			})}
		</SettingsCard>
	);
}
