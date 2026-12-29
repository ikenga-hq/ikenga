// What a whole session came to, from its steps. Pure.

import { type Raw, type Step } from './model';
import { fileKey } from './place';

export interface ChangedFile {
	key: string;
	/** As the record has it. */
	path: string;
	added: number;
	removed: number;
	/** How many steps changed it. */
	times: number;
}

export interface Summary {
	from: string | null;
	to: string | null;
	/** From the first step to the last, whatever happened between. */
	seconds: number | null;
	files: ChangedFile[];
	/** How many commands changed files: which ones, only their steps say. */
	byCommands: number;
	requests: Step[];
	tools: Step[];
	/** Each file that was read counts. */
	uses: number;
	failed: number;
	/** It went on in a terminal, of which nothing is here. */
	away: boolean;
}

export function summaryOf(steps: readonly Step[], cwd: string | null): Summary {
	const files = new Map<string, ChangedFile>();
	const out: Summary = {
		from: null,
		to: null,
		seconds: null,
		files: [],
		byCommands: 0,
		requests: [],
		tools: [],
		uses: 0,
		failed: 0,
		away: false,
	};
	for (const step of steps) {
		const { raw } = step;
		const last = (step.reads ?? [raw]).at(-1);
		out.from ??= raw.at;
		out.to = last?.result?.at ?? last?.at ?? out.to;
		if (raw.kind === 'terminal') out.away = true;
		if (raw.kind === 'asked' || raw.kind === 'question') out.requests.push(step);
		if (raw.kind !== 'tool') continue;
		out.tools.push(step);
		out.uses += step.reads?.length ?? 1;
		const { result } = raw;
		if (result && !result.ok && !result.denied) out.failed++;
		if (!result?.ok) continue;
		if (raw.act !== 'edit') {
			if (result.files > 0) out.byCommands++;
			continue;
		}
		const key = fileKey(raw.target, cwd);
		const had = files.get(key) ?? { key, path: raw.target, added: 0, removed: 0, times: 0 };
		files.set(key, {
			...had,
			added: had.added + (result.added || raw.added || 0),
			removed: had.removed + (result.removed || raw.removed || 0),
			times: had.times + 1,
		});
	}
	out.files = [...files.values()];
	const [a, b] = [Date.parse(out.from ?? ''), Date.parse(out.to ?? '')];
	if (Number.isFinite(a) && Number.isFinite(b)) out.seconds = Math.max(0, (b - a) / 1000);
	return out;
}

const names = (r: Raw, key: string, cwd: string | null): boolean => {
	const tool = r.kind === 'asked' ? r.tool : r;
	return (
		tool?.kind === 'tool' &&
		(tool.act === 'read' || tool.act === 'edit') &&
		fileKey(tool.target, cwd) === key
	);
};

/** Whether a step read or changed the file, or asked to. */
export const isAbout = (s: Step, key: string, cwd: string | null): boolean =>
	(s.reads ?? [s.raw]).some((r) => names(r, key, cwd));
