// Spending, in words: amounts, months, how close to a limit, and the request to
// go past one. No calls to the host here, so any surface can use it.

import type { NotificationRow, SpendingOverview, SpendLine } from '@/lib/tauri-cmd';

export const SPENDING_ROUTE = '/settings/spending';
/** Refused, and said in the conversation, when a turn would pass a limit. */
export const SPENDING_LIMIT_CODE = 'spending_limit';

const cents = new Intl.NumberFormat('en-US', {
	style: 'currency',
	currency: 'USD',
	minimumFractionDigits: 2,
	maximumFractionDigits: 2,
});

/** "$25.00". A cost too small for that isn't shown as nothing. */
export function spent(usd: number): string {
	return usd > 0 && usd < 0.01 ? 'under $0.01' : cents.format(usd);
}

/** A limit: "$25", or "$25.50". */
export function amount(usd: number): string {
	return cents.format(usd).replace(/\.00$/, '');
}

const MAX_USD = 1_000_000;

/** What someone typed as an amount, or `null` when it isn't one. */
export function readAmount(text: string): number | null {
	const m = /^\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?$/.exec(text.trim());
	if (!m) return null;
	const usd = Number(m[1].replaceAll(',', '') + (m[2] ?? ''));
	return usd > 0 && usd <= MAX_USD ? usd : null;
}

export const NOT_AN_AMOUNT = 'Write an amount in dollars, such as 25 or 12.50.';

/** Under the round amount nearest a fifth of the limit: $5 for $25. */
export function suggestedExtra(limitUsd: number): number {
	const fifth = limitUsd / 5;
	let best = 1;
	for (let ten = 1; ten <= MAX_USD; ten *= 10) {
		for (const n of [1, 2, 5]) if (n * ten <= fifth) best = n * ten;
	}
	return best;
}

/** What may be spent this month in all, or `null` for no limit. */
export function allowed(line: Pick<SpendLine, 'limit_usd' | 'extra_usd'>): number | null {
	return line.limit_usd === null ? null : line.limit_usd + line.extra_usd;
}

/** Whole per cent of what is allowed. Only a reached limit reads as 100. */
export function share(line: SpendLine): number | null {
	const most = allowed(line);
	if (most === null) return null;
	if (line.state === 'reached') return 100;
	return most > 0 ? Math.min(99, Math.floor((line.spent_usd / most) * 100)) : 0;
}

export function runsNotKnown(n: number): string {
	return `${n.toLocaleString()} ${n === 1 ? 'run' : 'runs'}, cost not known`;
}

export const nothingSpent = (o: SpendingOverview): boolean =>
	o.total_usd === 0 &&
	o.own_sign_in_usd === 0 &&
	[...o.people, ...o.agents].every((l) => l.spent_usd === 0 && l.unpriced_runs === 0);

const at = (month: string): Date => {
	const [year, m] = month.split('-').map(Number);
	return new Date(year, m - 1, 1);
};

/** "December", or "December 2025" when it isn't `now`'s year. */
export function monthName(month: string, now: string): string {
	const sameYear = month.slice(0, 4) === now.slice(0, 4);
	return at(month).toLocaleDateString(undefined, {
		month: 'long',
		...(sameYear ? {} : { year: 'numeric' }),
	});
}

/** `now` and the eleven months before it, newest first. */
export function monthsBack(now: string): string[] {
	const from = at(now);
	return Array.from({ length: 12 }, (_, i) => {
		const d = new Date(from.getFullYear(), from.getMonth() - i, 1);
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
	});
}

const PROVIDERS: Record<string, string> = {
	anthropic: 'Claude (Anthropic)',
	claude: 'Claude (Anthropic)',
	openai: 'OpenAI',
	openrouter: 'OpenRouter',
	google: 'Google',
	gemini: 'Google',
	aimlapi: 'AI/ML API',
	unknown: 'Provider not known',
};

export function providerName(id: string): string {
	return Object.hasOwn(PROVIDERS, id.toLowerCase()) ? PROVIDERS[id.toLowerCase()] : id;
}

/** The request behind a "Needs you" row about spending. */
export interface SpendAsk {
	requestId: string;
	limitUsd: number | null;
}

type Action = { kind?: unknown; requestId?: unknown; limitUsd?: unknown } | null;

export function spendAskOf(row: Pick<NotificationRow, 'action'>): SpendAsk | null {
	const a = row.action as Action;
	if (a?.kind !== 'spending.decide' || typeof a.requestId !== 'string') return null;
	return {
		requestId: a.requestId,
		limitUsd: typeof a.limitUsd === 'number' ? a.limitUsd : null,
	};
}

/** Rows that lead to the Spending page: a request, and the 80% warning. */
export function leadsToSpending(row: Pick<NotificationRow, 'action'>): boolean {
	const kind = (row.action as Action)?.kind;
	return kind === 'spending.decide' || kind === 'open.spending';
}
