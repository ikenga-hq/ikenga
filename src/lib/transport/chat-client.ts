import { ChannelSocket, type ChatSocket } from './chat-channel';
import { connectionStateStore } from './connection-state';
import { isTauri, transportToken, withShareQuery } from './index';
import { capsReconnectAllowed, handleAccessClose } from './ws-close';

/** `?token=` for T0; nothing under T1, where the session cookie rides the
 *  WebSocket handshake (G-PRINCIPAL §2.3). */
function tokenQuery(): string {
	const token = transportToken();
	return token ? `?token=${encodeURIComponent(token)}` : '';
}

// ─── the wire (docs/chat/spec.md §6; `session_host/socket.rs`) ───────────────

export type SessionState =
	| 'starting'
	| 'idle'
	| 'running'
	| 'needs_you'
	| 'failed'
	| 'interrupted'
	| 'parked'
	| 'in_terminal';

/** A conversation the server owns. Snake_case, like `ChiCacheRow`. */
export interface SessionRow {
	id: string;
	engine_id: string;
	title: string | null;
	cwd: string;
	project_id: string | null;
	model: string | null;
	/** Chosen for this conversation; `null` or absent: the engine's usual one. */
	effort?: string | null;
	mode: string;
	state: SessionState;
	/** Why it is failed, interrupted or paused. */
	error: string | null;
	started_at: string | null;
	last_seen_at: string | null;
	archived_at: number | null;
	/** What the engine that has it runs on. Absent where there is nothing to
	 *  choose. */
	account?: 'shared' | 'own' | null;
	/** Who else had it on a shared key, and goes on with that. */
	shares?: string[];
}

/** What the engine can do. Leave out a control it can't honour. */
export interface SessionCapabilities {
	approvals: boolean;
	always_allow: boolean;
	questions: boolean;
	streaming: boolean;
	set_model: boolean;
	/** How much it can be told to think, least first. Empty, or absent from an
	 *  older server: it can't be told. */
	efforts?: string[];
	modes: string[];
	images: boolean;
	history: boolean;
	open_in_terminal: boolean;
}

/** What a prompt carries. An attachment is uploaded first (spec §6.6). */
export type PromptBlock = { type: 'text'; text: string } | { type: 'attachment'; id: string };

/** A prompt waiting its turn. `path` is left out of its attachments. */
export interface QueuedPrompt {
	client_id: string;
	text: string;
	attachments?: { id: string; name: string; mime: string; size: number }[];
}

/** One logged event: an ACP `SessionUpdate` (`sessionUpdate`), or one of
 *  Ikenga's own (`type`). Show an unknown one as such; never drop it. */
export type SessionEvent = Record<string, unknown> & { sessionUpdate?: string; type?: string };

export interface SessionEventMessage {
	type: 'event';
	seq: number;
	/** ms */
	time: number;
	event: SessionEvent;
}

/** The terminal that has a conversation (docs/chat/spec.md §8). */
export interface SessionTerminal {
	terminal_id: string;
	/** `null`: opened before the server restarted, so it has no screen now. */
	pty_id: string | null;
	/** ms */
	since: number;
	by: { via: string; device_id?: string; name?: string };
}

/** Something to type after `/` (docs/chat/spec.md §5.9). */
export interface SlashCommand {
	/** Without the `/`. */
	name: string;
	description: string;
	/** What can follow it: `[name]`. */
	hint?: string;
	aliases?: string[];
}

/** Where else a conversation goes (docs/chat/spec.md §5.8). */
export interface SessionReach {
	/** `null`: off. `waiting`: on again once the engine runs. */
	remote_control: { state: 'connecting' | 'on' | 'waiting'; url: string | null } | null;
	/** Turned on in this conversation. */
	chrome: boolean;
}

interface SessionStateFields {
	session: SessionRow;
	turn_started_at: number | null;
	/** Of the engine that has it now. */
	capabilities: SessionCapabilities;
	controller: 'conversation' | 'terminal';
	/** While `controller` is `terminal`. Not said in a share. */
	terminal?: SessionTerminal | null;
	/** Not said in a share, nor by an older server. */
	reach?: SessionReach;
}

export type ChatServerMessage =
	| ({
			type: 'hello';
			epoch: string;
			first_seq: number;
			last_seq: number;
			/** Events follow from the next one. Above 0 for a device with nothing
			 *  stored in a long conversation: page back with `sessionEvents`. */
			after_seq: number;
			can: {
				send: boolean;
				set_mode: boolean;
				/** Whether the mode that asks nothing may be turned on from here. */
				skip_everything?: boolean;
				reason: 'share_read_only' | 'view_only' | null;
			};
	  } & SessionStateFields)
	| ({ type: 'state' } & SessionStateFields)
	/** What the engine takes after `/`, all of it, each time that changed. */
	| { type: 'commands'; commands: SlashCommand[] }
	/** What was drawn no longer matches the log: clear, then draw what follows. */
	| { type: 'reset'; epoch: string; after_seq: number }
	| SessionEventMessage
	| {
			type: 'queued';
			prompts: QueuedPrompt[];
			/** Set when they wait for a person (`releaseQueue`), not for the turn:
			 *  how the last turn ended. */
			held: 'cancelled' | 'error' | 'interrupted' | 'expired' | 'spending_limit' | null;
	  }
	| {
			type: 'ack';
			re?: string;
			client_id?: string;
			request_id?: string;
			/** For a prompt. `duplicate`: this `client_id` was accepted before.
			 *  `done`: a command that Ikenga carried out, so no turn follows. */
			status?: 'running' | 'queued' | 'duplicate' | 'done';
			was_running?: boolean;
	  }
	| {
			type: 'error';
			code: string;
			message?: string;
			missing?: string[];
			re?: string;
			client_id?: string;
			request_id?: string;
	  };

/** No such conversation, or not for this account. Reconnecting won't help. */
export const CHAT_CLOSE_NOT_FOUND = 4404;

/** `WebSocket.OPEN`. */
const SOCKET_OPEN = 1;

const BUSY: readonly SessionState[] = ['starting', 'running', 'needs_you'];

export type ChatConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface ChatConnectionStatusInfo {
	state: ChatConnectionState;
	attempt: number;
	nextRetryDelayMs: number;
}

/**
 * One device's view of a conversation: over the WebSocket `/ws/chat/:id` in a
 * browser, over a Tauri channel in the desktop app, whose host is in the app
 * itself. Everything below is the same for both.
 *
 * The turn runs on the host whether or not this is connected. After a
 * reconnect the client asks for what came after the last event it handed on,
 * so `onMessage` sees every event once, in order; and it sends again any
 * prompt the server never answered, under the same `client_id`, which the
 * server runs at most once.
 */
export class ChatWebSocketClient {
	private ws: ChatSocket | null = null;
	private state: ChatConnectionState = 'disconnected';
	private attempt = 0;
	private nextRetryDelayMs = 1000;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private forgetRetry: (() => void) | null = null;
	private isExplicitDisconnect = false;

	/** The log this device has drawn, and up to where. */
	private position: { epoch: string; seq: number } | null = null;
	/** `client_id` → the prompt, until the server answers it. */
	private unanswered = new Map<string, PromptBlock[]>();

	constructor(
		private readonly sessionId: string,
		private readonly onMessage: (message: ChatServerMessage) => void,
		private readonly onStatusChange?: (info: ChatConnectionStatusInfo) => void
	) {}

	public get connectionState(): ChatConnectionState {
		return this.state;
	}

	private setStatus(
		state: ChatConnectionState,
		attempt = this.attempt,
		nextRetryDelayMs = this.nextRetryDelayMs
	): void {
		this.state = state;
		this.attempt = attempt;
		this.nextRetryDelayMs = nextRetryDelayMs;
		this.onStatusChange?.({ state, attempt, nextRetryDelayMs });
	}

	connect(): void {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		this.isExplicitDisconnect = false;
		this.setStatus(this.attempt > 0 ? 'reconnecting' : 'connecting');

		let ws: ChatSocket;
		try {
			ws = this.openSocket();
		} catch (err) {
			console.error('Failed to open a chat connection:', err);
			this.scheduleReconnect();
			return;
		}
		this.ws = ws;

		ws.onopen = () => {
			this.attempt = 0;
			this.nextRetryDelayMs = 1000;
			this.setStatus('connected');
			connectionStateStore.socketConnected(`chat:${this.sessionId}`);
			this.send(
				this.position
					? { type: 'attach', epoch: this.position.epoch, after_seq: this.position.seq }
					: { type: 'attach' }
			);
			for (const [clientId, content] of this.unanswered) this.sendPromptFrame(clientId, content);
		};

		ws.onmessage = (event) => {
			// A socket this client has replaced has nothing more to say.
			if (this.ws !== ws || typeof event.data !== 'string') return;
			let message: ChatServerMessage;
			try {
				message = JSON.parse(event.data);
			} catch (e) {
				console.error('Failed to parse chat message:', e);
				return;
			}
			if (this.track(message)) this.onMessage(message);
		};

		ws.onerror = (err) => {
			console.warn('[chat-client] connection error:', err);
		};

		ws.onclose = (ev?: CloseEvent) => {
			if (this.ws !== ws && this.ws !== null) return;
			if (this.isExplicitDisconnect || ev?.code === CHAT_CLOSE_NOT_FOUND) {
				connectionStateStore.agentTurnEnded(this.sessionId);
				this.setStatus('disconnected', 0, 1000);
				return;
			}
			// G-ACCESS §3.10: 4401 → the re-auth overlay, no retry (it would
			// be refused); 4403 → reconnect now with the new caps. The turn
			// itself keeps running on the host.
			const access = handleAccessClose(ev?.code, ev?.reason);
			if (access === 'revoked') {
				this.setStatus('disconnected', 0, 1000);
				return;
			}
			if (access === 'caps_changed' && capsReconnectAllowed(this)) {
				this.attempt = 0;
				this.connect();
				return;
			}
			this.scheduleReconnect();
		};
	}

	private openSocket(): ChatSocket {
		if (isTauri()) return new ChannelSocket(this.sessionId);
		const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
		// G-ACCESS §4.5.2 (WP-76): in share mode the socket selects the share.
		const uri = withShareQuery(
			`${protocol}//${window.location.host}/ws/chat/${encodeURIComponent(this.sessionId)}${tokenQuery()}`
		);
		return new WebSocket(uri);
	}

	/** Note what a message says about where this device is. `false`: an event
	 *  already handed on. */
	private track(message: ChatServerMessage): boolean {
		switch (message.type) {
			case 'hello':
				// Sent before any `reset`, so only a first attach starts here.
				this.position ??= { epoch: message.epoch, seq: message.after_seq };
				this.countTurn(message.session.state);
				break;
			case 'reset':
				this.position = { epoch: message.epoch, seq: message.after_seq };
				break;
			case 'event':
				if (this.position) {
					if (message.seq <= this.position.seq) return false;
					this.position.seq = message.seq;
				}
				break;
			case 'state':
				this.countTurn(message.session.state);
				break;
			case 'ack':
			case 'error':
				if (message.re === 'prompt' && message.client_id) {
					this.unanswered.delete(message.client_id);
				}
				break;
		}
		return true;
	}

	/** So the connection banner can say how many turns are running from
	 *  something it counted. */
	private countTurn(state: SessionState): void {
		if (BUSY.includes(state)) connectionStateStore.agentTurnStarted(this.sessionId);
		else connectionStateStore.agentTurnEnded(this.sessionId);
	}

	private scheduleReconnect(): void {
		this.attempt += 1;
		const delay = Math.min(1000 * 2 ** (this.attempt - 1), 16000);
		this.setStatus('reconnecting', this.attempt, delay);

		this.reconnectTimer = setTimeout(() => {
			this.connect();
		}, delay);
		this.forgetRetry ??= connectionStateStore.onRetryNow(`chat:${this.sessionId}`, () => {
			if (!this.reconnectTimer) return false;
			this.connect();
			return true;
		});
	}

	private send(message: Record<string, unknown>): boolean {
		if (this.ws?.readyState !== SOCKET_OPEN) return false;
		this.ws.send(JSON.stringify(message));
		return true;
	}

	private sendPromptFrame(clientId: string, content: PromptBlock[]): void {
		this.send({ type: 'prompt', client_id: clientId, content });
	}

	/** Send a prompt, now or on the next connection. The returned `client_id`
	 *  is on its `ack` / `error` and on its `user_message` event. */
	sendPrompt(
		text: string,
		attachmentIds: string[] = [],
		clientId: string = crypto.randomUUID()
	): string {
		const content: PromptBlock[] = attachmentIds.map((id) => ({ type: 'attachment', id }));
		if (text) content.push({ type: 'text', text });
		this.unanswered.set(clientId, content);
		this.sendPromptFrame(clientId, content);
		return clientId;
	}

	/** Take back a prompt that hasn't run: from here if the server never
	 *  answered it, else from its queue. */
	unqueue(clientId: string): void {
		this.unanswered.delete(clientId);
		this.send({ type: 'unqueue', client_id: clientId });
	}

	/** The rest act on what is on screen, so they are not kept for later:
	 *  `false` when not connected. */
	cancel(): boolean {
		return this.send({ type: 'cancel' });
	}

	/** Run a held queue. Sending any prompt releases it too, after that turn. */
	releaseQueue(): boolean {
		return this.send({ type: 'release_queue' });
	}

	/** A message is likely to come from here, so the engine can start. */
	prepare(): boolean {
		return this.send({ type: 'prepare' });
	}

	/** `answers`: question text → the choice, several choices, or free text. */
	answerQuestion(requestId: string, answers: Record<string, string | string[]>): boolean {
		return this.send({ type: 'answer_question', request_id: requestId, answers });
	}

	setModel(model: string): boolean {
		return this.send({ type: 'set_model', model });
	}

	/** `null`: the engine's usual one. */
	setEffort(effort: string | null): boolean {
		return this.send({ type: 'set_effort', effort });
	}

	/** Go on with another engine; `null`: its default model. */
	switchEngine(engine: string, model: string | null): boolean {
		return this.send({ type: 'switch_engine', engine, ...(model ? { model } : {}) });
	}

	setMode(mode: string): boolean {
		return this.send({ type: 'set_mode', mode });
	}

	disconnect(): void {
		this.isExplicitDisconnect = true;
		this.forgetRetry?.();
		this.forgetRetry = null;
		connectionStateStore.agentTurnEnded(this.sessionId);
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.ws) {
			this.ws.close();
			this.ws = null;
		}
		this.setStatus('disconnected', 0, 1000);
	}
}
