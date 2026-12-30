// Which models can be chosen. Claude's come from the catalog; another engine
// is asked, in the conversation's folder, once somebody opens the menu: it
// runs the engine's own command for it.
import { useEffect, useState } from 'react';

import { findModel, MODEL_CATALOG } from '@/lib/model-catalog';
import { type AiAccount, sessionModels } from '@/lib/tauri-cmd';
import { toStartError } from './start';

const CLAUDE = MODEL_CATALOG.models.map((m) => m.id);
/** Long enough to reopen the menu, short enough to find a new provider. */
const KEEP_MS = 60_000;
const asked = new Map<string, { at: number; models: Promise<string[]> }>();

function ask(engine: string, cwd: string | null, account: AiAccount | null): Promise<string[]> {
	const key = JSON.stringify([engine, cwd, account]);
	const known = asked.get(key);
	if (known && Date.now() - known.at < KEEP_MS) return known.models;
	const models = sessionModels(engine, cwd, account);
	asked.set(key, { at: Date.now(), models });
	models.catch(() => asked.delete(key));
	return models;
}

export interface EngineModels {
	models: readonly string[];
	/** Still asking, or why there is no answer. */
	note: string | null;
}

export function useEngineModels(
	engine: string,
	cwd: string | null,
	/** What it runs on, where that is known: each can offer others. */
	account: AiAccount | null,
	wanted: boolean
): EngineModels {
	const claude = engine === 'claude-code';
	const key = `${engine}\n${cwd ?? ''}\n${account ?? ''}`;
	const [got, setGot] = useState<(EngineModels & { key: string }) | null>(null);
	useEffect(() => {
		if (claude || !wanted) return;
		let here = true;
		ask(engine, cwd, account).then(
			(models) => here && setGot({ key, models, note: null }),
			(e) => here && setGot({ key, models: [], note: toStartError(e).message })
		);
		return () => {
			here = false;
		};
	}, [claude, wanted, engine, cwd, account, key]);
	if (claude) return { models: CLAUDE, note: null };
	return got?.key === key ? got : { models: [], note: wanted ? 'Asking for its models…' : null };
}

/** What to call a model here: OpenCode's are `provider/model`, and Codex's
 *  are written the way OpenAI writes them (`gpt-5.1-codex` → GPT-5.1 Codex). */
export function modelName(id: string): string {
	const known = findModel(id);
	if (known) return known.family.replace(/^Claude /, '');
	const gpt = /^gpt-([^-/]+)((?:-[^-/]+)*)$/.exec(id);
	if (gpt) {
		const words = gpt[2].split('-').filter(Boolean);
		return [`GPT-${gpt[1]}`, ...words.map((w) => w[0].toUpperCase() + w.slice(1))].join(' ');
	}
	return id.slice(id.indexOf('/') + 1);
}

/** By provider, in the engine's own order; `null` when they name none. */
export function byProvider(models: readonly string[]): [string | null, string[]][] {
	const groups = new Map<string | null, string[]>();
	for (const m of models) {
		const provider = m.includes('/') ? m.slice(0, m.indexOf('/')) : null;
		groups.set(provider, [...(groups.get(provider) ?? []), m]);
	}
	return [...groups];
}
