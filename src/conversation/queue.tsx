// Messages that wait for their turn. After a stop, a failure or a restart they
// are held: nothing runs until a person says so (docs/chat/spec.md §6.1).
import { Paperclip, X } from 'lucide-react';
import { useEffect, useRef } from 'react';

import type { SessionView } from './contract';
import { Btn, engineName } from './parts';
import { atSpendingLimit } from './spending';

function heldBecause(held: NonNullable<SessionView['held']>, engine: string): string {
	switch (held) {
		case 'cancelled':
			return 'Held because you stopped';
		case 'error':
			return 'Held because the turn failed';
		case 'interrupted':
			return `Held because ${engine} was interrupted`;
		default:
			return 'Held because nobody answered';
	}
}

export function Queue({
	view,
	connected,
	editable,
	onEmptied,
}: {
	view: SessionView;
	connected: boolean;
	/** This person may change it. */
	editable: boolean;
	/** The last one was removed from here: focus needs a new home. */
	onEmptied: () => void;
}) {
	const { queue, held, actions } = view;
	const list = useRef<HTMLUListElement>(null);
	const removed = useRef<{ index: number; id: string } | null>(null);
	const latest = useRef(onEmptied);
	latest.current = onEmptied;

	useEffect(() => {
		const was = removed.current;
		if (!was || queue.some((q) => q.client_id === was.id)) return;
		removed.current = null;
		const left = list.current?.querySelectorAll<HTMLElement>('[data-remove]');
		if (left?.length) left[Math.min(was.index, left.length - 1)].focus();
		else latest.current();
	}, [queue]);

	if (queue.length === 0) return null;
	return (
		<ul ref={list} className="cvw-queue" aria-label="Queued messages">
			{held && (
				<li className="held">
					<p>
						{atSpendingLimit(view)
							? 'Held because a spending limit is reached'
							: heldBecause(held, engineName(view.session?.engine_id))}
					</p>
					{editable && (
						<Btn
							look="ghost"
							off={!connected}
							onClick={() => {
								actions.releaseQueue();
								latest.current();
							}}
						>
							Send now
						</Btn>
					)}
				</li>
			)}
			{queue.map((q, index) => {
				const files = (q.attachments ?? []).map((a) => a.name).join(', ');
				const text = [q.text, files].filter(Boolean).join(', ') || 'Attached files';
				return (
					<li key={q.client_id}>
						<p title={text}>
							<span className="sr-only">Queued: </span>
							{q.text || (!files && text)}
							{files && (
								<span className="files">
									{q.text && <span className="sr-only">, with </span>}
									<Paperclip aria-hidden="true" />
									{files}
								</span>
							)}
						</p>
						{editable && (
							<Btn
								look="ghost"
								data-remove=""
								off={!connected}
								aria-label={`Remove queued message: ${text}`}
								onClick={() => {
									removed.current = { index, id: q.client_id };
									actions.unqueue(q.client_id);
								}}
							>
								<X aria-hidden="true" />
							</Btn>
						)}
					</li>
				);
			})}
		</ul>
	);
}
