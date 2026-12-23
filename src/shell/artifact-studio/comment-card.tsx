// Writing a comment on one part of the page, beside that part.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PanelButton } from '@/components/ui/panel-button';
import { useFocusTrap } from '@/lib/a11y/focus';
import { focusMarkerProps } from '@/lib/keymap/context-keys';
import { useCommands } from '@/lib/keymap/dispatcher';
import { toast } from '@/lib/toast';
import { forgetText, keepText, keptText } from '@/lib/work-lists/kept-text';
import { errorText } from '@/lib/work-lists/words';
import { FIELD } from '@/shell/work-lists/page';
import type { PickResult } from './pick-result';
import { asksYou, placeName, useSendTo } from './send-to';
import { SendToMenu } from './send-to-menu';
import { usePostComment } from './use-post-comment';

const WIDTH = 320;
const GAP = 12;

/** "h1 — Splits needing review" → “Splits needing review” */
function partName(label: string): string {
	const text = label
		.replace(/^\S+(\s\S+\s)?/, '')
		.replace(/\s+/g, ' ')
		.trim();
	return text ? `“${text}”` : 'this part';
}

interface CommentCardProps {
	pick: PickResult;
	/** Where it was clicked, on the screen. */
	at: { x: number; y: number };
	path: string;
	paneId?: string;
	/** `made`: a comment was saved. */
	onClose: (made: boolean) => void;
}

export function CommentCard({ pick, at, path, paneId, onClose }: CommentCardProps) {
	const key = `comment.${path}|${pick.selector}`;
	const [text, setText] = useState(() => keptText<string>(key) ?? '');
	const [problem, setProblem] = useState<string | null>(null);
	const { to, sessions, choose } = useSendTo(path, paneId);
	const { post, busy, mayNotSend, mayNotComment } = usePostComment(path);
	const box = useRef<HTMLDivElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const [top, setTop] = useState(at.y + GAP);
	useFocusTrap(box, { enabled: true, initialFocusSelector: 'textarea' });

	useLayoutEffect(() => {
		const height = box.current?.offsetHeight ?? 0;
		setTop(Math.max(GAP, Math.min(at.y + GAP, window.innerHeight - height - GAP)));
	}, [at.y]);
	useEffect(() => field.current?.focus(), []);

	const write = (next: string) => {
		setText(next);
		if (next.trim()) keepText(key, next);
		else forgetText(key);
	};
	const send = async () => {
		if (busy || !text.trim() || mayNotComment) return;
		setProblem(null);
		try {
			const done = await post(
				{
					selector: pick.selector,
					text: text.trim(),
					positionX: pick.positionX,
					positionY: pick.positionY,
					screenshotBase64: pick.screenshotBase64,
				},
				to
			);
			forgetText(key);
			toast({ label: done.said, variant: done.sent ? undefined : 'error' });
			onClose(true);
		} catch (e) {
			setProblem(`Not saved: ${errorText(e)}`);
		}
	};
	useCommands({ 'studio.pin-submit': () => void send() }, { enabled: true });

	return createPortal(
		<div
			ref={box}
			role="dialog"
			aria-modal="true"
			aria-labelledby="comment-card-title"
			data-comment-card=""
			onKeyDown={(e) => {
				if (e.key !== 'Escape' || e.defaultPrevented) return;
				e.preventDefault();
				// What was typed is there again on the next click on this part.
				onClose(false);
			}}
			className="fixed z-50 flex flex-col gap-2.5 rounded-[var(--radius-lg)] border border-[var(--edge)] bg-[var(--bg-raised)] p-3 text-[13px] text-foreground shadow-xl"
			style={{
				width: `min(${WIDTH}px, calc(100vw - ${2 * GAP}px))`,
				left: Math.max(GAP, Math.min(at.x + GAP, window.innerWidth - WIDTH - GAP)),
				top,
			}}
		>
			<h2 id="comment-card-title" className="font-semibold [overflow-wrap:anywhere]">
				Comment on {partName(pick.elementLabel)}
			</h2>
			<textarea
				ref={field}
				aria-label="Your comment"
				placeholder="What should change here?"
				rows={3}
				value={text}
				onChange={(e) => write(e.target.value)}
				disabled={busy}
				className={`${FIELD} resize-y py-2`}
				{...focusMarkerProps('pin-composer')}
			/>
			{(problem || mayNotComment) && (
				<p role="alert" className="text-xs text-[var(--danger-text)]">
					{problem ?? mayNotComment}
				</p>
			)}
			<div className="flex items-center justify-end gap-1">
				{!mayNotSend && <SendToMenu to={to} sessions={sessions} onChoose={(p) => void choose(p)} />}
				<PanelButton
					kind="quiet"
					onClick={() => {
						forgetText(key);
						onClose(false);
					}}
				>
					Cancel
				</PanelButton>
				<PanelButton
					kind="primary"
					disabled={busy || !text.trim() || Boolean(mayNotComment)}
					onClick={() => void send()}
				>
					{busy ? 'Sending…' : mayNotSend ? 'Save' : to.kind === 'copy' ? 'Copy' : 'Send'}
				</PanelButton>
			</div>
			{!mayNotSend && asksYou(to) && (
				<p className="text-xs text-muted-foreground">
					{placeName(to)} is waiting for your answer. Your comment goes to it after that.
				</p>
			)}
		</div>,
		document.body
	);
}
