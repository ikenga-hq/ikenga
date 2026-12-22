// A followed conversation in the desktop app: the messages of
// `/ws/chat/:id` over a Tauri channel (`src-tauri/src/commands/sessions.rs`),
// behind the part of `WebSocket` that `chat-client.ts` uses. Both ends run
// the same server code, so only the carrier differs.

/** What `chat-client.ts` needs of a socket. A `WebSocket` is one. */
export interface ChatSocket {
	readonly readyState: number;
	onopen: ((ev: never) => unknown) | null;
	onmessage: ((ev: MessageEvent) => unknown) | null;
	onerror: ((ev: never) => unknown) | null;
	onclose: ((ev: CloseEvent) => unknown) | null;
	send(data: string): void;
	close(): void;
}

/** `WebSocket.OPEN` and friends, by number: no `WebSocket` is involved. */
const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

/** What a `WebSocket` reports when the connection just went. */
const CLOSE_ABNORMAL = 1006;

const commands = () => import('../tauri-cmd');

export class ChannelSocket implements ChatSocket {
	readyState = CONNECTING;
	onopen: ((ev: never) => unknown) | null = null;
	onmessage: ((ev: MessageEvent) => unknown) | null = null;
	onerror: ((ev: never) => unknown) | null = null;
	onclose: ((ev: CloseEvent) => unknown) | null = null;

	private id: string | null = null;
	/** Two `invoke`s may arrive in either order, so each send waits for the
	 *  one before: a stop must not overtake the prompt it stops. */
	private sending: Promise<void> = Promise.resolve();
	/** It ended from the other side: nothing more can be delivered. */
	private lost = false;

	constructor(sessionId: string) {
		void this.open(sessionId);
	}

	private async open(sessionId: string): Promise<void> {
		try {
			const { sessionSocketOpen, sessionSocketClose } = await commands();
			const id = await sessionSocketOpen(sessionId, (frame) => {
				if (this.readyState === CLOSED) return;
				if (frame.kind === 'message') {
					this.onmessage?.({ data: frame.data } as MessageEvent);
				} else {
					this.closed(frame.code, frame.reason);
				}
			});
			if (this.readyState === CLOSED) {
				// Closed while it was opening, or there was nothing to open.
				await sessionSocketClose(id);
				return;
			}
			this.id = id;
			this.readyState = OPEN;
			this.onopen?.(undefined as never);
		} catch (e) {
			this.failed(e);
		}
	}

	send(data: string): void {
		if (this.readyState !== OPEN || this.id === null) return;
		const id = this.id;
		this.sending = this.sending.then(async () => {
			if (this.lost) return;
			try {
				await (await commands()).sessionSocketSend(id, data);
			} catch (e) {
				// Whatever wasn't delivered is sent again after a reconnect,
				// or reported as not sent (`chat-client.ts`).
				this.failed(e);
			}
		});
	}

	/** Unlike a `WebSocket`, says nothing to `onclose`: the caller knows. */
	close(): void {
		if (this.readyState === CLOSED) return;
		this.readyState = CLOSED;
		this.release();
	}

	private failed(error: unknown): void {
		if (this.readyState === CLOSED) return;
		this.onerror?.(error as never);
		this.closed(CLOSE_ABNORMAL, '');
	}

	private closed(code: number, reason: string): void {
		this.readyState = CLOSED;
		this.lost = true;
		this.release();
		this.onclose?.({ code, reason } as CloseEvent);
	}

	private release(): void {
		const id = this.id;
		this.id = null;
		if (id === null) return;
		// After what was sent just before, which still counts: a pane closed
		// right after pressing Send.
		void this.sending.then(async () => (await commands()).sessionSocketClose(id)).catch(() => {});
	}
}
