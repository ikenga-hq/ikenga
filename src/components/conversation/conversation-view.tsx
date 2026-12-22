// Draws a conversation (`lib/conversation/model`): what the person said, what
// the agent answered, and its tool calls collapsed to one line each. Read
// only, and laid out to fit whatever holds it. Not for `src/shell/companion/`
// (ADR-021).

import { ChevronRight } from 'lucide-react';
import { memo } from 'react';

import { Markdown } from '@/components/markdown';
import type { ConversationItem, ToolCall } from '@/lib/conversation/model';

export function ConversationView({
	items,
	live = false,
}: {
	items: ConversationItem[];
	/** The conversation may still grow: a call with no result is running. */
	live?: boolean;
}) {
	return (
		<ol aria-label="Conversation" className="m-0 flex list-none flex-col gap-3 p-0">
			{items.map((item) => (
				<li key={item.key} data-turn={item.kind} className="min-w-0">
					{item.kind === 'user' ? (
						<UserTurn text={item.text} />
					) : item.kind === 'assistant' ? (
						<AssistantTurn text={item.text} />
					) : item.kind === 'thinking' ? (
						<Collapsed label="Thinking">
							<Pre text={item.text} />
						</Collapsed>
					) : (
						<div className="flex flex-col gap-1">
							{item.calls.map((call) => (
								<ToolRow key={call.id} call={call} live={live} />
							))}
						</div>
					)}
				</li>
			))}
		</ol>
	);
}

const UserTurn = memo(function UserTurn({ text }: { text: string }) {
	return (
		<div className="rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--bg-sunken)] px-3 py-2">
			<div className="mb-0.5 text-[length:var(--text-micro)] font-semibold text-[var(--fg-muted)]">
				Prompt
			</div>
			<p className="m-0 whitespace-pre-wrap break-words text-[length:var(--text-body-sm)] text-[var(--fg)]">
				{text}
			</p>
		</div>
	);
});

// Memoized: markdown is the expensive part, and a poll changes only the end.
const AssistantTurn = memo(function AssistantTurn({ text }: { text: string }) {
	return (
		<Markdown
			content={text}
			density="compact"
			linkPaths={false}
			blockImages
			className="min-w-0 break-words text-[length:var(--text-body-sm)] leading-relaxed [&_table]:block [&_table]:overflow-x-auto"
		/>
	);
});

const TOOL_STATE: Record<ToolCall['state'], string> = {
	pending: 'no result',
	ok: 'done',
	error: 'failed',
};

const ToolRow = memo(function ToolRow({ call, live }: { call: ToolCall; live: boolean }) {
	const state = call.state === 'pending' && live ? 'running' : TOOL_STATE[call.state];
	return (
		<Collapsed
			label={call.name}
			summary={call.summary}
			state={state}
			failed={call.state === 'error'}
		>
			{call.input && <Pre title="Input" text={call.input} />}
			{call.output !== null && <Pre title="Result" text={call.output || '(empty)'} />}
		</Collapsed>
	);
});

function Collapsed({
	label,
	summary,
	state,
	failed = false,
	children,
}: {
	label: string;
	summary?: string;
	state?: string;
	failed?: boolean;
	children: React.ReactNode;
}) {
	return (
		<details className="group rounded-[var(--radius-sm)] border border-[var(--border-soft)]">
			<summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 px-2 py-1 font-mono text-[length:var(--text-micro)] text-[var(--fg-muted)] [&::-webkit-details-marker]:hidden">
				<ChevronRight
					aria-hidden
					className="size-3 flex-none transition-transform group-open:rotate-90"
				/>
				<span className="flex-none font-semibold text-[var(--fg)]">{label}</span>
				{summary && <span className="min-w-0 truncate">{summary}</span>}
				{state && (
					<span className={`ml-auto flex-none pl-1 ${failed ? 'text-[var(--danger)]' : ''}`}>
						{state}
					</span>
				)}
			</summary>
			<div className="flex flex-col gap-2 border-t border-[var(--border-soft)] p-2">{children}</div>
		</details>
	);
}

function Pre({ title, text }: { title?: string; text: string }) {
	return (
		<div className="min-w-0">
			{title && (
				<div className="mb-0.5 text-[length:var(--text-micro)] text-[var(--fg-muted)]">{title}</div>
			)}
			<pre className="m-0 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] bg-[var(--bg-sunken)] p-2 font-mono text-[length:var(--text-micro)] text-[var(--fg)]">
				{text}
			</pre>
		</div>
	);
}
