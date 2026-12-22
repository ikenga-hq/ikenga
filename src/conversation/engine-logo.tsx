// The engine's own mark, in one colour (docs/chat/design/README.md, decision
// 15): colour in this view means state, and Claude's orange would read as
// "needs you". It takes the colour of the text around it.

import Antigravity from '@lobehub/icons/es/Antigravity/components/Mono';
import Claude from '@lobehub/icons/es/Claude/components/Mono';
import Codex from '@lobehub/icons/es/Codex/components/Mono';
import Gemini from '@lobehub/icons/es/Gemini/components/Mono';
import OpenCode from '@lobehub/icons/es/OpenCode/components/Mono';
import { Bot } from 'lucide-react';

// `components/Mono` and not the logo's index, which brings all of `@lobehub/ui`.

const ENGINES = {
	'claude-code': { name: 'Claude', Mark: Claude },
	codex: { name: 'Codex', Mark: Codex },
	opencode: { name: 'OpenCode', Mark: OpenCode },
	gemini: { name: 'Gemini', Mark: Gemini },
	antigravity: { name: 'Antigravity', Mark: Antigravity },
} as const;

/** Ids differ a little between tables (`claude`, `antigravity-cli`). */
function known(engineId: string) {
	const id = engineId.toLowerCase();
	const key = (Object.keys(ENGINES) as (keyof typeof ENGINES)[]).find(
		(k) => id === k || id.startsWith(k) || (k === 'claude-code' && id.startsWith('claude'))
	);
	return key ? ENGINES[key] : null;
}

/** What to call an engine in a sentence: "Claude wants to run a command". */
export function engineName(engineId: string | null | undefined): string {
	if (!engineId) return 'The engine';
	return known(engineId)?.name ?? engineId.charAt(0).toUpperCase() + engineId.slice(1);
}

export function EngineLogo({
	engine,
	size = 16,
	decorative = false,
	className,
}: {
	/** An `engine_id`, such as `claude-code`. */
	engine: string;
	size?: number;
	/** The engine's name is written next to it, so don't read it twice. */
	decorative?: boolean;
	className?: string;
}) {
	const Mark = known(engine)?.Mark ?? Bot;
	const name = engineName(engine);
	return (
		<span
			{...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': name })}
			title={decorative ? undefined : name}
			className={className}
			style={{ display: 'inline-flex', flex: 'none', color: 'var(--fg-muted)' }}
		>
			<Mark size={size} aria-hidden />
		</span>
	);
}
