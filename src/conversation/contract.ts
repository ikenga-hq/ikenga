// What the parts of the conversation view agree on (docs/chat/spec.md §9;
// looks: docs/chat/design/README.md). The parts are built separately, so a
// change here is a change for all of them.
//
// Never import `src/conversation` from `src/shell/companion/` (ADR-021).

import type {
	ChatServerMessage,
	SessionCapabilities,
	SessionReach,
	SessionRow,
	SessionState,
	SessionTerminal,
	SlashCommand,
} from '@/lib/transport/chat-client';
import type { ConnectionProblem, SessionFile } from './files';

type Hello = Extract<ChatServerMessage, { type: 'hello' }>;
type Queued = Extract<ChatServerMessage, { type: 'queued' }>;

// ─── what is drawn ───────────────────────────────────────────────────────────

/** Who did something. `name` is what to show ("Ned's phone"); absent in a
 *  share, which is not told which of the owner's devices it was. */
export interface Who {
	via: string;
	device_id?: string;
	name?: string;
}

export interface Step {
	id: string;
	/** ACP `ToolKind`: read, edit, delete, move, search, execute, think, fetch, other. */
	kind: string;
	title: string;
	/** The file or command it acted on, whole. */
	target: string | null;
	state: 'running' | 'done' | 'failed';
	startedAt: number;
	endedAt: number | null;
	output: string | null;
	truncated: boolean;
	diffs: { path: string; oldText: string | null; newText: string }[];
	files: SessionFile[];
}

/** One thing in a turn, in the order it happened. Keys are stable: they come
 *  from ids or sequence numbers, never from position. */
export type TurnItem =
	| { type: 'text'; key: string; text: string; streaming: boolean }
	| { type: 'reasoning'; key: string; text: string; ms: number | null }
	/** Consecutive reads and searches. Edits, commands, subagents and files
	 *  end a group (design decision 14). */
	| { type: 'steps'; key: string; steps: Step[] }
	| { type: 'edit'; key: string; step: Step }
	| { type: 'command'; key: string; step: Step }
	| { type: 'subagent'; key: string; step: Step; items: TurnItem[] }
	| { type: 'files'; key: string; files: SessionFile[] }
	| { type: 'ask'; key: string; ask: Ask }
	| { type: 'question'; key: string; question: Question }
	| {
			type: 'notice';
			key: string;
			code: string;
			text: string;
			/** Where to go about it. */
			url?: string;
			/** Of the message it answers, when that was a command Ikenga carried
			 *  out itself. */
			clientId?: string;
	  }
	/** Shown as "unsupported event", never dropped. */
	| { type: 'unknown'; key: string; event: unknown };

export interface Turn {
	/** `turn_id`. */
	id: string;
	prompt: {
		text: string;
		attachments: SessionFile[];
		from: Who | null;
		at: number;
		clientId: string | null;
	} | null;
	items: TurnItem[];
	/** Who had the conversation then. */
	engine: string;
	startedAt: number;
	/** `null` while it runs. */
	end: {
		reason: 'end_turn' | 'cancelled' | 'error' | 'interrupted' | 'expired';
		error: string | null;
		durationMs: number | null;
		/** Absent when unknown or not for this person: draw nothing. */
		costUsd?: number;
		/** The whole conversation's cost at that point; absent likewise. */
		totalUsd?: number;
	} | null;
}

interface Request {
	/** `request_id`. */
	id: string;
	/** The row in the notification centre. */
	notificationId: number | null;
	/** When it was asked: the card says how long it has waited. */
	askedAt?: number | null;
	expiresAt: number | null;
	/** `null` while open. */
	resolved: { outcome: string; by: Who | null; at: number } | null;
}

/** An approval, from a conversation or from the inbox (a terminal's hook). */
export interface Ask extends Request {
	engine: string;
	tool: string;
	kind: string;
	/** The whole command, path or address. Never shorten it. */
	target: string | null;
	/** Where it would happen. With it, the card can say that a file is
	 *  outside the project. */
	cwd?: string | null;
	/** The engine's own words for it: quoted, never stated as fact. */
	claim: string | null;
	diffs: Step['diffs'];
	/** Not all of it is here: it was cut at 64 KB, or what it is about hasn't
	 *  loaded. Say so; the person can't see what they would allow. */
	incomplete?: boolean;
}

export interface Question extends Request {
	engine: string;
	questions: {
		question: string;
		header?: string;
		multiSelect?: boolean;
		options: { label: string; description?: string }[];
	}[];
	/** What was answered, once `resolved`: `question_resolved.answers`. */
	answers?: Answers | null;
}

/** Question text → the choice, several choices, or free text. */
export type Answers = Record<string, string | string[]>;

// ─── one open conversation ───────────────────────────────────────────────────

/** Everything the view knows about a conversation, live. From
 *  `useSession(sessionId)`. */
export interface SessionView {
	/** `null` until the first answer. */
	session: SessionRow | null;
	state: SessionState | null;
	turnStartedAt: number | null;
	/** The terminal it is in, while `state` is `in_terminal`. */
	terminal: SessionTerminal | null;
	/** What `/remote-control` and `/chrome` turned on. */
	reach?: SessionReach | null;
	/** What the engine takes after `/`. Empty until it runs, or can't say. */
	commands?: SlashCommand[];
	turns: Turn[];
	queue: Queued['prompts'];
	held: Queued['held'];
	capabilities: SessionCapabilities | null;
	can: Hello['can'] | null;
	/** The conversation can't be followed right now, or ever. */
	problem: ConnectionProblem | null;
	hasEarlier: boolean;
	loadEarlier(): Promise<void>;
	/** Set while an older part is shown that doesn't reach the newest messages:
	 *  what to draw instead of `turns`, which stay the newest. */
	past?: PastView | null;
	/** The message someone went to, from search. */
	goal?: Goal | null;
	/** Prompts sent and not yet answered by the server. */
	sending: { clientId: string; text: string }[];
	/** Why the last send, stop or change was refused; cleared by the next. */
	refused: { code: string; message: string } | null;
	actions: SessionActions;
}

/** A part of a long conversation, far from its end. */
export interface PastView {
	turns: Turn[];
	hasEarlier: boolean;
	loadEarlier(): Promise<void>;
	/** The messages after these. Once they reach the newest, `past` ends. */
	loadLater(): Promise<void>;
	/** Back to the newest messages. */
	leave(): void;
}

export interface Goal {
	/** The row it is in, by its item's key. */
	key: string;
	/** What was looked for, to mark in it. */
	words: string;
	/** Another each time, so going to the same one twice works. */
	n: number;
}

/** Each does nothing, and says so in `refused`, when it isn't possible. */
export interface SessionActions {
	/** Attachments must be uploaded already. */
	send(text: string, attachments: SessionFile[]): void;
	unqueue(clientId: string): void;
	releaseQueue(): void;
	stop(): void;
	/** Get the engine ready for a message that is likely to come. Never says
	 *  that it couldn't: the message does. */
	prepare(): void;
	/** Through `permission_decide`, like every other approval. Rejects with a
	 *  sentence to show: the card says it, not `refused`. */
	decide(ask: Ask, allow: boolean): Promise<void>;
	answer(question: Question, answers: Answers): void;
	setModel(model: string): void;
	/** `null`: the engine's usual one. */
	setEffort(effort: string | null): void;
	/** Go on with another engine; `null`: its default model. */
	switchEngine(engine: string, model: string | null): void;
	setMode(mode: string): void;
	rename(title: string): Promise<void>;
	archive(archived: boolean): Promise<void>;
	/** Move it to the engine's own screen in a terminal. Ask first: other
	 *  permission rules apply there. `null`: refused. */
	openTerminal(): Promise<SessionTerminal | null>;
	/** Bring it back, ending the engine in the terminal. Ask first. */
	takeBack(): Promise<void>;
	/** Removes Ikenga's copy and its attachments. Ask first. */
	remove(): Promise<void>;
}

// ─── the parts ───────────────────────────────────────────────────────────────

/** A pane, or a phone's screen. The width of the element decides the layout
 *  (design decision 1); `touch` only sizes the controls. */
export interface ConversationProps {
	sessionId: string;
	touch?: boolean;
	/** The phone's way back to the list. */
	onBack?: () => void;
	/** Show files beside the conversation. Without it they open over it. */
	onOpenFiles?: (files: SessionFile[], index: number) => void;
	/** Show the terminal a conversation is in. Without it, this device has no
	 *  terminals, and moving to one isn't offered. */
	onShowTerminal?: (terminal: SessionTerminal, session: SessionRow) => void;
	/** Open the Spending page. Without it, a limit is only said in words. */
	onShowSpending?: () => void;
	/** Show what was done in it, step by step. Without it that isn't offered. */
	onReplay?: () => void;
	/** It was deleted, or is not there: leave. */
	onGone?: () => void;
}

export interface NewConversationProps {
	touch?: boolean;
	projectId?: string | null;
	onCreated: (sessionId: string) => void;
	onShowSpending?: () => void;
	onCancel?: () => void;
}

export interface TimelineProps {
	view: SessionView;
	touch: boolean;
	onOpenFiles: (files: SessionFile[], index: number) => void;
}

export interface ComposerProps {
	view: SessionView;
	touch: boolean;
}

export interface AskCardProps {
	ask: Ask;
	/** `null` when this person may decide; else why not. */
	blocked: string | null;
	onDecide: (allow: boolean) => Promise<void>;
	/** In the inbox: opens where it was asked. */
	onOpen?: () => void;
	touch?: boolean;
}

export interface QuestionCardProps {
	question: Question;
	blocked: string | null;
	onAnswer: (answers: Answers) => void;
	touch?: boolean;
}
