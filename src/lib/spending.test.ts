import { describe, expect, it } from 'vitest';

import {
	allowed,
	amount,
	leadsToSpending,
	monthName,
	monthsBack,
	readAmount,
	runsNotKnown,
	share,
	spendAskOf,
	spent,
	suggestedExtra,
} from './spending';
import type { SpendLine } from './tauri-cmd';

const line = (o: Partial<SpendLine>): SpendLine => ({
	id: 'a',
	name: 'a',
	spent_usd: 0,
	unpriced_runs: 0,
	limit_usd: 25,
	limit_source: 'default',
	extra_usd: 0,
	state: 'ok',
	...o,
});

describe('amounts', () => {
	it('shows cents for what was spent, and only when needed for a limit', () => {
		expect(spent(25)).toBe('$25.00');
		expect(spent(1234.5)).toBe('$1,234.50');
		expect(spent(0)).toBe('$0.00');
		expect(spent(0.004)).toBe('under $0.01');
		expect(amount(25)).toBe('$25');
		expect(amount(12.5)).toBe('$12.50');
	});

	it('reads what a person types, and nothing else', () => {
		expect(readAmount('25')).toBe(25);
		expect(readAmount(' $12.50 ')).toBe(12.5);
		expect(readAmount('1,200')).toBe(1200);
		for (const no of ['', '0', '-5', '1,50', '1.234', 'ten', '5 dollars', '1e9', '9999999']) {
			expect(readAmount(no), no).toBeNull();
		}
	});

	it('offers a round amount, about a fifth of the limit', () => {
		expect([2, 25, 80, 200, 1500].map(suggestedExtra)).toEqual([1, 5, 10, 20, 200]);
	});
});

describe('how close to a limit', () => {
	it('counts what was allowed on top', () => {
		expect(allowed(line({ extra_usd: 5 }))).toBe(30);
		expect(share(line({ spent_usd: 15, extra_usd: 5 }))).toBe(50);
		expect(share(line({ limit_usd: null, spent_usd: 90 }))).toBeNull();
	});

	it('says 100% only for a limit that is reached', () => {
		expect(share(line({ spent_usd: 24.99, state: 'near' }))).toBe(99);
		expect(share(line({ spent_usd: 25.4, state: 'reached' }))).toBe(100);
	});

	it('names runs without a price', () => {
		expect(runsNotKnown(1)).toBe('1 run, cost not known');
		expect(runsNotKnown(3)).toBe('3 runs, cost not known');
	});
});

describe('months', () => {
	it('go back over the new year, and name another year', () => {
		const back = monthsBack('2026-02');
		expect(back).toHaveLength(12);
		expect(back.slice(0, 3)).toEqual(['2026-02', '2026-01', '2025-12']);
		expect(monthName('2026-01', '2026-02')).not.toContain('2026');
		expect(monthName('2025-12', '2026-02')).toContain('2025');
	});
});

describe('a row about spending', () => {
	it('is told by its action', () => {
		const ask = { action: { kind: 'spending.decide', requestId: 'r', limitUsd: 25 } };
		expect(spendAskOf(ask)).toEqual({ requestId: 'r', limitUsd: 25 });
		expect(spendAskOf({ action: { kind: 'spending.decide' } })).toBeNull();
		expect(spendAskOf({ action: null })).toBeNull();
		expect(leadsToSpending({ action: { kind: 'open.spending' } })).toBe(true);
		expect(leadsToSpending({ action: { kind: 'open.terminal' } })).toBe(false);
	});
});
