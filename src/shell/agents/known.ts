// The agents Access can tell about. On a server with accounts, the server knows
// them and can stop one. On a computer of one's own they are the ones that have
// spent something or have a limit, and they run as its person.

import { useQuery } from '@tanstack/react-query';

import { useAccessAgents } from '@/lib/queries/agents';
import { spendingQueryOptions, useSpendingLiveSync } from '@/lib/queries/spending';
import type { AccessAgent } from '@/lib/tauri-cmd';
import { NO_NAME } from '@/shell/spending/spending';

export interface KnownAgents {
	/** `null` until it is known, or when it couldn't be read. */
	agents: AccessAgent[] | null;
	/** They can be stopped here, and are given what they use. */
	server: boolean;
	error: unknown;
	pending: boolean;
	retry: () => void;
}

export function useKnownAgents(): KnownAgents {
	useSpendingLiveSync();
	const known = useAccessAgents();
	const alone = known.data?.available === false;
	const spending = useQuery({ ...spendingQueryOptions(null), enabled: alone });
	const from = alone ? spending : known;
	const agents = alone
		? (spending.data?.agents.map((a) => ({
				id: a.id,
				name: a.name,
				person_id: a.person_id,
				person: '',
				mine: true,
				stopped: null,
			})) ?? null)
		: (known.data?.agents ?? null);
	return {
		agents: agents?.map((a) => ({ ...a, name: a.name || NO_NAME })) ?? null,
		server: known.data?.available === true,
		error: from.isError ? from.error : null,
		pending: from.isPending,
		retry: () => void from.refetch(),
	};
}
