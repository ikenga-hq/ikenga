// What a new Claude conversation or terminal runs on: the person's default,
// and another for this one where both can be used. Each form draws it itself.

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { keyTrouble } from '@/lib/ai-accounts';
import { useAiAccounts } from '@/lib/queries/ai-accounts';
import { spendingQueryOptions } from '@/lib/queries/spending';
import { queryClient } from '@/lib/query-client';
import { allowed, spent } from '@/lib/spending';
import type { AiAccount } from '@/lib/tauri-cmd';

export interface AccountChoice {
	/** Not known yet. */
	pending: boolean;
	/** The shared key can be used here. Without it nothing is asked or said. */
	offered: boolean;
	/** What the next one runs on. `null`: not asked, so nothing is sent. */
	account: AiAccount | null;
	options: { value: AiAccount; label: string }[];
	/** What the chosen one means now. */
	about: string;
	choose: (account: AiAccount) => void;
}

export function useAccountChoice(claude: boolean): AccountChoice {
	const read = useAiAccounts(claude);
	const accounts = read.data;
	const [picked, setPicked] = useState<AiAccount | null>(null);
	const key = accounts?.available && accounts.me.may_use_shared ? accounts.shared : null;
	const offered = claude && Boolean(key);
	const account = offered ? (picked ?? accounts?.me.default ?? 'shared') : null;
	const spending = useQuery(
		{ ...spendingQueryOptions(null), enabled: account === 'shared' },
		queryClient
	).data;
	const mine = spending?.people.find((p) => p.id === spending.me);
	const most = mine ? allowed(mine) : null;
	const left = mine && most !== null ? Math.max(0, most - mine.spent_usd) : null;

	let about = '';
	if (account === 'own') about = 'Your own Claude plan. It isn’t counted towards a limit here.';
	else if (key) {
		about =
			(key.state === 'refused' && keyTrouble('refused', accounts?.can_manage ?? false)) ||
			(left === 0
				? 'You have nothing left of your limit this month. The owner has to allow more.'
				: left !== null
					? `You have ${spent(left)} left of your limit this month.`
					: 'Paid for by the owner of the key.');
	}
	return {
		pending: read.isLoading,
		offered,
		account,
		options: [
			{ value: 'shared', label: `The shared key${key ? ` (${key.name})` : ''}` },
			{ value: 'own', label: 'Your own Claude sign-in' },
		],
		about,
		choose: setPicked,
	};
}
