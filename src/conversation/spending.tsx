// At a spending limit a conversation starts no new turn, and says why. This is
// the way from there to the Spending page.

import { createContext, useContext } from 'react';

import { SPENDING_LIMIT_CODE } from '@/lib/spending';
import type { SessionView } from './contract';

/** Opens the Spending page. `null` where this device has none, as on a phone:
 *  the words alone are shown there. */
export const ShowSpending = createContext<(() => void) | null>(null);

export function SeeSpending({
	code,
	className = 'cvw-btn ghost',
}: {
	code: string | null | undefined;
	className?: string;
}) {
	const show = useContext(ShowSpending);
	if (code !== SPENDING_LIMIT_CODE || !show) return null;
	return (
		<button type="button" className={className} onClick={show}>
			See spending
		</button>
	);
}

/** The last thing that happened here is that a limit stopped it. */
export function atSpendingLimit(view: Pick<SessionView, 'turns' | 'refused'>): boolean {
	if (view.refused?.code === SPENDING_LIMIT_CODE) return true;
	const last = view.turns.at(-1)?.items.at(-1);
	return last?.type === 'notice' && last.code === SPENDING_LIMIT_CODE;
}
