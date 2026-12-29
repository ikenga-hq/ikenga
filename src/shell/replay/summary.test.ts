import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

import type { ReplayPage } from '@/lib/tauri-cmd';

import { Entries, stepsOf, wordsOf } from './model';
import { isAbout, summaryOf } from './summary';

const LOGS = 'src-tauri/src/server/shared/testdata/conversation-logs';
const read = (name: string) => {
	const { page } = JSON.parse(readFileSync(`${LOGS}/${name}.answers.json`, 'utf8')) as {
		page: ReplayPage;
	};
	const all = new Entries();
	all.add(page.entries);
	return { steps: stepsOf(all.all), cost: all.cost };
};

it.each(['claude-code', 'opencode', 'codex'])('sums up a true log: %s', (name) => {
	const { steps, cost } = read(name);
	const s = summaryOf(steps, '/home/ada/site');
	expect(s.files).toMatchObject([{ path: '/home/ada/site/index.html', times: 2 }]);
	expect(s.files[0]?.added).toBeGreaterThanOrEqual(4);
	expect(s.requests.length).toBeGreaterThan(2);
	expect(s.seconds).toBeGreaterThan(0);
	expect(s.failed).toBeGreaterThan(0);
	// Codex doesn't say what it cost: that is not known, and not nothing.
	if (name === 'claude-code') expect(cost).toBeGreaterThan(0);
	if (name === 'codex') expect(cost).toBeNull();
	const about = steps.filter((x) => isAbout(x, s.files[0]?.key ?? '', '/home/ada/site'));
	expect(about.length).toBeGreaterThanOrEqual(2);
	for (const x of about) {
		expect(JSON.stringify([wordsOf(x, null), x.raw])).toContain('index.html');
	}
});

it('is empty for nothing', () => {
	expect(summaryOf([], null)).toMatchObject({ seconds: null, files: [], requests: [], tools: [] });
});
