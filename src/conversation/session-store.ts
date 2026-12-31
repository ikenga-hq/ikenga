// One conversation, followed for every view of it on this device: the
// socket, the events it sent, older pages, and what a person does. React
// comes in only at `use-session.ts`.

import { parseAccessError, permissionDecide } from '@/lib/access/client';
import {
	sessionArchive,
	sessionDelete,
	sessionEvents,
	sessionOpenTerminal,
	sessionRename,
	sessionTakeBack,
} from '@/lib/tauri-cmd';
import {
	type ChatConnectionStatusInfo,
	type ChatServerMessage,
	ChatWebSocketClient,
	type SessionEventMessage,
	type SessionTerminal,
} from '@/lib/transport/chat-client';
import type { Goal, PastView, SessionActions, SessionView } from './contract';
import { clearDraft } from './drafts';
import type { ConnectionProblem } from './files';
import { ConversationModel } from './model';

/** Streamed text is drawn at most this often. */
const FLUSH_MS = 40;
/** A view that is replaced by another (a moved tab) keeps the connection. */
const LINGER_MS = 3000;
const PAGE = 200;
/** Events fetched after a message someone goes to; the rest of the page is
 *  what came before it. */
const AFTER_GOAL = 120;
let goals = 0;

/** What went wrong, without the command's name and code in front:
 *  `session_rename: not_found: No such conversation.` */
function refusal(e: unknown): { code: string; message: string } {
	const { code, message } = parseAccessError(e);
	if (code) return { code, message };
	const m = /^(?:session_\w+|permission_decide):\s*([a-z_]+):\s*([\s\S]+)$/.exec(message);
	return m ? { code: m[1], message: m[2] } : { code: 'failed', message };
}

export class SessionStore {
	private client: ChatWebSocketClient;
	private model = new ConversationModel('');
	private view: SessionView;
	private listeners = new Set<() => void>();
	private incoming: SessionEventMessage[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;
	private lingering: ReturnType<typeof setTimeout> | null = null;

	private epoch: string | null = null;
	private firstSeq = 1;
	/** The log's end when we attached: until then history is still arriving. */
	private lastSeq = 0;
	private seen = 0;
	private paging: Promise<void> | null = null;
	/** Older pages stop here: the server had nothing before it. */
	private noneBefore = false;
	/** An older part, when what someone went to is far from the end. */
	private past: ConversationModel | null = null;
	private pastPaging: Promise<void> | null = null;
	/** Where someone wants to go, until it is on screen. */
	private wanted: { seq: number; words: string } | null = null;
	/** The one of those being fetched. */
	private fetching: object | null = null;
	private connected = false;

	constructor(
		private readonly id: string,
		private readonly onIdle: () => void
	) {
		this.client = new ChatWebSocketClient(
			id,
			(m) => this.receive(m),
			(s) => this.status(s)
		);
		this.view = {
			session: null,
			state: null,
			turnStartedAt: null,
			terminal: null,
			reach: null,
			commands: [],
			turns: [],
			queue: [],
			held: null,
			capabilities: null,
			can: null,
			problem: null,
			hasEarlier: false,
			loadEarlier: () => this.loadEarlier(),
			past: null,
			goal: null,
			sending: [],
			refused: null,
			actions: this.actions(),
		};
	}

	// ── for React ────────────────────────────────────────────────────────

	getView = (): SessionView => this.view;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		if (this.lingering) {
			clearTimeout(this.lingering);
			this.lingering = null;
		} else if (this.listeners.size === 1) this.connect();
		return () => {
			this.listeners.delete(listener);
			if (this.listeners.size) return;
			this.lingering = setTimeout(() => {
				this.lingering = null;
				this.disconnect();
				this.onIdle();
			}, LINGER_MS);
		};
	};

	private online = () => {
		if (this.view.problem && !this.final()) this.client.connect();
	};
	private offline = () => {
		if (!this.final()) this.set({ problem: { kind: 'offline' } });
	};

	/** Drop the connection and try again now. */
	retry(): void {
		this.retrying = true;
		this.client.disconnect();
		this.retrying = false;
		this.client.connect();
	}
	private retrying = false;

	private connect(): void {
		globalThis.addEventListener?.('online', this.online);
		globalThis.addEventListener?.('offline', this.offline);
		this.client.connect();
	}

	private disconnect(): void {
		globalThis.removeEventListener?.('online', this.online);
		globalThis.removeEventListener?.('offline', this.offline);
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.client.disconnect();
	}

	private set(change: Partial<SessionView>): void {
		this.view = { ...this.view, ...change };
		for (const l of this.listeners) l();
	}

	private final(): boolean {
		const kind = this.view.problem?.kind;
		return kind === 'gone' || kind === 'refused';
	}

	// ── from the server ──────────────────────────────────────────────────

	private status(s: ChatConnectionStatusInfo): void {
		this.connected = s.state === 'connected';
		if (this.final()) return;
		let problem: ConnectionProblem | null = this.view.problem;
		if (s.state === 'connected') problem = null;
		else if (s.state === 'reconnecting') {
			problem =
				globalThis.navigator?.onLine === false
					? { kind: 'offline' }
					: { kind: 'reconnecting', attempt: s.attempt, retryInMs: s.nextRetryDelayMs };
		} else if (
			s.state === 'disconnected' &&
			!this.retrying &&
			(this.listeners.size || this.lingering)
		) {
			// Not asked for by us, and not retried: access was taken away.
			problem = { kind: 'refused', message: 'This device can no longer open it. Sign in again.' };
		}
		if (problem !== this.view.problem) this.set({ problem });
	}

	private receive(m: ChatServerMessage): void {
		switch (m.type) {
			case 'event':
				this.seen = m.seq;
				this.incoming.push(m);
				this.soon();
				return;
			case 'hello':
				this.flush();
				if (this.epoch === null) this.epoch = m.epoch;
				this.firstSeq = m.first_seq ?? 1;
				this.lastSeq = m.last_seq ?? 0;
				this.seen = Math.max(this.seen, m.after_seq);
				this.model.setSession(m.session.engine_id, m.session.cwd || null);
				this.publish({
					session: m.session,
					state: m.session.state,
					turnStartedAt: m.turn_started_at,
					terminal: m.terminal ?? null,
					reach: m.reach ?? null,
					capabilities: m.capabilities,
					can: m.can,
					problem: null,
				});
				this.seek();
				return;
			case 'reset':
				this.past = null;
				this.wanted = null;
				this.incoming = [];
				this.model.clear();
				this.epoch = m.epoch;
				this.seen = m.after_seq;
				this.noneBefore = false;
				this.paging = null;
				this.publish({});
				return;
			case 'state':
				// After the events that led to it, so "Ready" never shows before
				// the end of the turn does.
				this.flush();
				this.set({
					session: m.session,
					state: m.session.state,
					turnStartedAt: m.turn_started_at,
					terminal: m.terminal ?? null,
					reach: m.reach ?? null,
					// Another engine can have it since the last one.
					capabilities: m.capabilities ?? this.view.capabilities,
				});
				return;
			case 'commands':
				this.set({ commands: m.commands });
				return;
			case 'queued':
				this.flush();
				this.publish({ queue: m.prompts, held: m.held });
				return;
			case 'ack':
				// Otherwise it goes once it is drawn as a turn or in the queue.
				if (m.re === 'prompt' && m.client_id && m.status === 'duplicate') {
					this.forget(m.client_id);
				}
				return;
			case 'error': {
				if (this.view.session === null && !m.re) {
					// The socket closes after this, for good.
					const problem: ConnectionProblem =
						m.code === 'not_found'
							? { kind: 'gone' }
							: { kind: 'refused', message: m.message ?? 'This conversation can’t be opened.' };
					this.set({ problem });
					return;
				}
				if (m.code === 'not_found' && !m.re) {
					this.set({ problem: { kind: 'gone' } });
					return;
				}
				// Nobody asked for it, and an older server doesn't know it.
				if (m.re === 'prepare') return;
				if (m.re === 'prompt' && m.client_id) this.forget(m.client_id);
				this.set({
					refused: { code: m.code, message: m.message ?? refusalText(m.missing) },
				});
			}
		}
	}

	private forget(clientId: string): void {
		this.set({ sending: this.view.sending.filter((p) => p.clientId !== clientId) });
	}

	private soon(): void {
		this.timer ??= setTimeout(() => {
			this.timer = null;
			this.flush();
		}, FLUSH_MS);
	}

	private flush(): void {
		if (!this.incoming.length) return;
		const events = this.incoming;
		this.incoming = [];
		this.model.push(events);
		this.publish({});
		this.seek();
	}

	/** Hand out the model as it is, with what depends on it. */
	private publish(change: Partial<SessionView>): void {
		const next = { ...this.view, ...change };
		const queued = new Set(next.queue.map((q) => q.client_id));
		// Drawn as sent until it is drawn as a turn or in the queue.
		const sending = next.sending.filter(
			(p) => !this.model.hasPrompt(p.clientId) && !queued.has(p.clientId)
		);
		const oldest = this.model.firstSeq ?? Number.POSITIVE_INFINITY;
		this.set({
			...change,
			turns: this.model.turns(),
			past: this.past && this.pastView(this.past),
			sending: sending.length === next.sending.length ? next.sending : sending,
			hasEarlier: !this.noneBefore && this.lastSeq > 0 && oldest > this.firstSeq,
		});
		this.completeRequest();
	}

	/** An open request must show what it would do. If that is in an older
	 *  page, fetch it without being asked. */
	private completeRequest(): void {
		const turn = this.view.turns.at(-1);
		if (!turn || turn.end || !this.view.hasEarlier || this.paging) return;
		const cut = turn.items.some(
			(i) => i.type === 'ask' && !i.ask.resolved && i.ask.incomplete && i.ask.target === null
		);
		if (cut) void this.loadEarlier().catch(() => {});
	}

	private loadEarlier(): Promise<void> {
		if (this.paging) return this.paging;
		if (!this.view.hasEarlier || this.epoch === null) return Promise.resolve();
		this.flush();
		// The newest events are still on their way.
		if (this.model.firstSeq === null && this.seen < this.lastSeq) return Promise.resolve();
		const { epoch } = this;
		const beforeSeq = this.model.firstSeq ?? undefined;
		const page = sessionEvents(this.id, { beforeSeq, limit: PAGE }).then((r) => {
			if (r.epoch !== this.epoch || epoch !== this.epoch) return;
			if (!r.events.length) this.noneBefore = true;
			else if (this.model.firstSeq === null) this.model.push(r.events);
			else this.model.prepend(r.events);
		});
		const done = page.finally(() => {
			if (this.paging === done) this.paging = null;
		});
		this.paging = done;
		// Published after `paging` is cleared, so the view can ask again.
		return done.then(() => this.publish({}));
	}

	// ── going to a message ───────────────────────────────────────────────

	/** Show the message that event `seq` is part of, and mark `words` in it.
	 *  It can be anywhere: only what is around it is fetched. Works before the
	 *  conversation is connected too. */
	goTo(seq: number, words: string): void {
		this.flush();
		this.wanted = { seq, words };
		this.seek();
	}

	private seek(): void {
		const { wanted, epoch } = this;
		// The newest events may still be on their way.
		if (!wanted || epoch === null || wanted.seq > this.seen) return;
		if (this.fetching === wanted) return;
		const newest = this.model.firstSeq ?? this.seen + 1;
		if (wanted.seq >= newest) {
			this.past = null;
			this.arrive(this.model);
			return;
		}
		const { past } = this;
		if (past && wanted.seq >= past.firstSeq! && wanted.seq <= past.lastSeq!) {
			this.arrive(past);
			return;
		}
		this.fetching = wanted;
		sessionEvents(this.id, { beforeSeq: wanted.seq + AFTER_GOAL + 1, limit: PAGE })
			.then((r) => {
				if (this.wanted !== wanted) return;
				if (r.epoch !== epoch || epoch !== this.epoch || !r.events.length) {
					throw new Error('not there');
				}
				const session = this.view.session;
				const part = new ConversationModel(session?.engine_id ?? '', session?.cwd ?? null, true);
				part.push(r.events);
				this.show(part);
				this.arrive(this.past ?? this.model);
			})
			.catch(() => {
				if (this.wanted !== wanted) return;
				this.wanted = null;
				this.refuse('not_loaded', 'That message couldn’t be loaded. Search for it again.');
			});
	}

	/** Draw `part`, by itself or, when it reaches the newest, joined to them. */
	private show(part: ConversationModel): void {
		this.pastPaging = null;
		const newest = this.model.firstSeq ?? this.seen + 1;
		if ((part.lastSeq ?? 0) >= newest - 1) {
			this.model.prepend(part.held());
			this.past = null;
		} else this.past = part;
	}

	private arrive(model: ConversationModel): void {
		const { seq, words } = this.wanted!;
		this.wanted = null;
		const key = model.rowAt(seq);
		const goal: Goal | null = key ? { key, words, n: ++goals } : null;
		this.publish({ goal });
		if (!goal) this.refuse('not_loaded', 'That message isn’t in this conversation any more.');
	}

	private pastView(part: ConversationModel): PastView {
		const was = this.view.past;
		const turns = part.turns();
		if (was && was.turns === turns) return was;
		return {
			turns,
			hasEarlier: part.firstSeq! > this.firstSeq,
			loadEarlier: () => this.pagePast(part.firstSeq!),
			loadLater: () => this.pagePast(part.lastSeq! + PAGE + 1),
			leave: () => {
				this.past = null;
				this.publish({});
			},
		};
	}

	/** Add the page before `beforeSeq` to the part on screen. */
	private pagePast(beforeSeq: number): Promise<void> {
		if (this.pastPaging) return this.pastPaging;
		const { past, epoch } = this;
		if (!past || beforeSeq <= this.firstSeq) return Promise.resolve();
		const page = sessionEvents(this.id, { beforeSeq, limit: PAGE }).then((r) => {
			if (this.past !== past || r.epoch !== epoch) return;
			const held = past.held().length;
			past.prepend(r.events);
			past.push(r.events);
			if (past.held().length === held) throw new Error('nothing there');
			this.show(past);
		});
		const done = page.finally(() => {
			if (this.pastPaging === done) this.pastPaging = null;
		});
		this.pastPaging = done;
		return done.then(() => this.publish({}));
	}

	// ── from the person ──────────────────────────────────────────────────

	private refuse(code: string, message: string): void {
		this.set({ refused: { code, message } });
	}

	/** Clear the last refusal, then check that anything can be sent at all. */
	private ready(needs: 'send' | 'set_mode' = 'send'): boolean {
		if (this.view.refused) this.set({ refused: null });
		if (!this.connected || !this.view.can) {
			this.refuse('not_connected', 'Not connected, so nothing was sent.');
			return false;
		}
		if (!this.view.can[needs]) {
			this.refuse(this.view.can.reason ?? 'forbidden', 'This device isn’t allowed to do that.');
			return false;
		}
		return true;
	}

	private went(ok: boolean): void {
		if (!ok) this.refuse('not_connected', 'Not connected, so nothing was sent.');
	}

	private async call(what: () => Promise<unknown>, then?: () => void): Promise<void> {
		if (this.view.refused) this.set({ refused: null });
		try {
			await what();
			then?.();
		} catch (e) {
			this.set({ refused: refusal(e) });
		}
	}

	private actions(): SessionActions {
		return {
			send: (text, attachments) => {
				const ids = attachments.flatMap((f) => (f.attachmentId ? [f.attachmentId] : []));
				if ((!text.trim() && !ids.length) || !this.ready()) return;
				const clientId = crypto.randomUUID();
				// What was just sent is at the end, so that is where to be.
				this.past = null;
				this.wanted = null;
				this.publish({ sending: [...this.view.sending, { clientId, text }] });
				this.client.sendPrompt(text, ids, clientId);
			},
			unqueue: (clientId) => {
				if (this.ready()) this.client.unqueue(clientId);
			},
			releaseQueue: () => {
				if (this.ready()) this.went(this.client.releaseQueue());
			},
			stop: () => {
				if (this.ready()) this.went(this.client.cancel());
			},
			prepare: () => {
				if (this.connected && this.view.can?.send) this.client.prepare();
			},
			decide: async (ask, allow) => {
				const row = ask.notificationId;
				if (row === null) {
					throw new Error('This request can’t be answered from here.');
				}
				// Said on the card itself, which can then be pressed again.
				try {
					await permissionDecide(row, allow ? 'allow_once' : 'deny');
				} catch (e) {
					throw new Error(refusal(e).message);
				}
			},
			answer: (question, answers) => {
				if (this.ready()) this.went(this.client.answerQuestion(question.id, answers));
			},
			setModel: (model) => {
				if (this.ready()) this.went(this.client.setModel(model));
			},
			setEffort: (effort) => {
				if (this.ready()) this.went(this.client.setEffort(effort));
			},
			switchEngine: (engine, model) => {
				if (this.ready()) this.went(this.client.switchEngine(engine, model));
			},
			setMode: (mode) => {
				if (this.ready('set_mode')) this.went(this.client.setMode(mode));
			},
			rename: (title) =>
				this.call(
					() => sessionRename(this.id, title),
					() => this.patch({ title })
				),
			archive: (archived) =>
				this.call(
					() => sessionArchive(this.id, archived),
					() => this.patch({ archived_at: archived ? Date.now() : null })
				),
			openTerminal: async () => {
				let opened: SessionTerminal | null = null;
				await this.call(async () => {
					opened = await sessionOpenTerminal(this.id);
				});
				return opened;
			},
			takeBack: () => this.call(() => sessionTakeBack(this.id, true)),
			remove: () =>
				this.call(
					() => sessionDelete(this.id),
					() => {
						clearDraft(this.id);
						this.set({ problem: { kind: 'gone' } });
						this.client.disconnect();
					}
				),
		};
	}

	private patch(change: Partial<NonNullable<SessionView['session']>>): void {
		if (this.view.session) this.set({ session: { ...this.view.session, ...change } });
	}
}

function refusalText(missing: string[] | undefined): string {
	return missing?.length ? 'This device isn’t allowed to do that.' : 'The server refused that.';
}

const stores = new Map<string, SessionStore>();

/** The one store for a conversation, made on first use. */
export function sessionStore(id: string): SessionStore {
	let store = stores.get(id);
	if (!store) {
		store = new SessionStore(id, () => {
			if (stores.get(id) === store) stores.delete(id);
		});
		stores.set(id, store);
	}
	return store;
}
