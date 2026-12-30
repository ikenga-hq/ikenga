// What a new conversation or terminal runs on: the person's default for that
// program, and another for this one where both can be used. Each form draws it
// itself.

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { AI_SERVICES, keyTrouble, usableKey } from '@/lib/ai-accounts';
import { useAiAccounts } from '@/lib/queries/ai-accounts';
import { spendingQueryOptions } from '@/lib/queries/spending';
import { queryClient } from '@/lib/query-client';
import { allowed, spent } from '@/lib/spending';
import type { AiAccount, AiProvider } from '@/lib/tauri-cmd';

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

/** `null`: nothing of what is started can run on a shared key. */
export function useAccountChoice(provider: AiProvider | null): AccountChoice {
	const read = useAiAccounts(provider !== null);
	const accounts = read.data;
	const [picked, setPicked] = useState<{ for: AiProvider; account: AiAccount } | null>(null);
	const key = provider && usableKey(accounts, provider);
	const offered = Boolean(key);
	const service = AI_SERVICES[provider ?? 'anthropic'];
	const account = offered
		? (picked?.for === provider && picked?.account) ||
			(provider && accounts?.providers[provider].me.default) ||
			'shared'
		: null;
	const spending = useQuery(
		{ ...spendingQueryOptions(null), enabled: account === 'shared' },
		queryClient
	).data;
	const mine = spending?.people.find((p) => p.id === spending.me);
	const most = mine ? allowed(mine) : null;
	const left = mine && most !== null ? Math.max(0, most - mine.spent_usd) : null;

	let about = '';
	if (account === 'own') about = `${service.plan}. It isn’t counted towards a limit here.`;
	else if (key) {
		about =
			(key.state === 'refused' && keyTrouble(service, 'refused', accounts?.can_manage ?? false)) ||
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
			{ value: 'own', label: `Your own ${service.program} sign-in` },
		],
		about,
		choose: (next) => provider && setPicked({ for: provider, account: next }),
	};
}
