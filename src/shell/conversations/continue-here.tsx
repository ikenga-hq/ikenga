// Over a terminal that Claude has left: carry on as a conversation
// (docs/chat/spec.md §8). Only when Claude's own hooks said which
// conversation it was; the folder is never used to guess.

import { MessageSquareText, X } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/ui/icon-button';
import { parseAccessError } from '@/lib/access/client';
import { currentShare } from '@/lib/transport';
import { useTerminalStore } from '@/terminal/session-store';

import { continueFromTerminal } from './open';
import { useConversationsEnabled } from './store';

export function ContinueHere({ sessionId }: { sessionId: string }) {
	const enabled = useConversationsEnabled();
	const left = useTerminalStore((s) => {
		const tab = s.tabs.find((t) => t.id === sessionId);
		const claude = tab?.spec.wrap && (tab.spec.wrap.engine ?? 'claude') === 'claude';
		// `claudeSessionId` is set for as long as Claude is running there.
		return claude && !tab.claudeSessionId ? (tab.lastClaudeSessionId ?? null) : null;
	});
	const [closed, setClosed] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	if (!enabled || !left || closed === left || currentShare() !== null) return null;
	const go = async () => {
		setBusy(true);
		setError(null);
		try {
			await continueFromTerminal(left);
		} catch (e) {
			const { message } = parseAccessError(e);
			setError(message.replace(/^session_continue:\s*[a-z_]+:\s*/, ''));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-[var(--bg-surface)] px-3 py-1.5 text-xs">
			<MessageSquareText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
			<p className="m-0 min-w-0 flex-1 text-foreground" role={error ? 'alert' : undefined}>
				{error ?? 'Claude has exited. You can go on with this as a conversation.'}
			</p>
			<Button size="sm" variant="outline" disabled={busy} onClick={() => void go()}>
				Continue here
			</Button>
			<IconButton aria-label="Hide this" title="Hide this" onClick={() => setClosed(left)}>
				<X className="size-3.5" />
			</IconButton>
		</div>
	);
}
