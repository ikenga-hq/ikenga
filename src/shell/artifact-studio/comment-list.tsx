import { useEffect, useRef, useState } from 'react';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { toast } from '@/lib/toast';
import { ago, errorText } from '@/lib/work-lists/words';
import { useMayNot } from '@/shell/automations/use-access';
import { CouldNotRead, Reading } from '@/shell/work-lists/list';
import { type NumberedComment, type useComments, useCommentsChanged } from './comments';
import { holdComment, letGo, useHeld, waitsBecause } from './held-comments';
import { asksYou, type Place, placeName, type SessionPlace, sendComment } from './send-to';

/** What is known of a comment, and nothing more: a comment records the kind of
 *  place it went to, not which session. */
function standing(c: NumberedComment, heldFor: SessionPlace | null, missing: boolean): string {
	if (c.status === 'resolved') return 'Done';
	const where = missing ? ' Its part isn’t on the page any more.' : '';
	if (c.status === 'in_progress') return `Being worked on.${where}`;
	if (heldFor) return `${waitsBecause(heldFor)}${where}`;
	const sent = {
		terminal: 'Sent to a session.',
		chi: 'Sent to a new run.',
		clipboard: 'Copied.',
	} as Record<string, string>;
	return `${(c.sink && sent[c.sink]) || 'Not sent yet.'}${where}`;
}

export function CommentList({
	comments,
	to,
	place,
	now,
	picked,
	missing,
	onPick,
}: {
	comments: ReturnType<typeof useComments>;
	to: Place;
	place: (session: string) => SessionPlace;
	now: number;
	picked: number | null;
	missing: readonly number[];
	onPick: (id: number | null) => void;
}) {
	const { all, problem, retry, setStatus } = comments;
	const held = useHeld();
	const changed = useCommentsChanged();
	const mayNot = useMayNot();
	const mayNotSend = mayNot('comment_route');
	const mayNotChange = mayNot('comment_set_status');
	const [busy, setBusy] = useState<number | null>(null);
	const list = useRef<HTMLUListElement>(null);
	useEffect(() => {
		if (picked === null) return;
		const row = list.current?.querySelector<HTMLElement>(`[data-comment="${picked}"]`);
		row?.scrollIntoView?.({ block: 'nearest' });
	}, [picked]);

	const send = async (c: NumberedComment, where: Place = to) => {
		const { id } = c;
		if (where.kind === 'session' && asksYou(where)) {
			await holdComment(c, where.id);
			return;
		}
		setBusy(id);
		// Claimed first: it may be due this moment.
		const session = held[id]?.session;
		const claimed = await letGo(id);
		if (session !== undefined && !claimed) {
			setBusy(null);
			changed();
			return;
		}
		try {
			toast({ label: await sendComment(id, where) });
		} catch (e) {
			if (session !== undefined) await holdComment(c, session);
			toast({ label: `Not sent: ${errorText(e)}`, variant: 'error' });
		} finally {
			setBusy(null);
			changed();
		}
	};

	const done = all?.filter((c) => c.status === 'resolved').length ?? 0;
	return (
		<section aria-label="Comments" className="flex flex-col">
			<div className="flex items-baseline justify-between gap-2 px-4 pb-2 pt-4">
				<h3 className="text-sm font-semibold text-foreground">Comments</h3>
				{all && all.length > 0 && (
					<span className="text-xs text-muted-foreground">
						{all.length - done} open, {done} done
					</span>
				)}
			</div>
			{problem && (
				<div className="px-4 pb-3">
					<CouldNotRead what="Couldn’t read the comments" why={problem} now={now} onRetry={retry} />
				</div>
			)}
			{!all && !problem && (
				<div className="px-4 pb-3">
					<Reading what="the comments" />
				</div>
			)}
			{all?.length === 0 && (
				<p className="px-4 pb-4 text-[13px] text-muted-foreground">
					None yet. Pick Comment above and click a part of the page, or write below about all of it.
				</p>
			)}
			{all && all.length > 0 && (
				<ul
					ref={list}
					className="divide-y divide-border-soft border-y border-border-soft text-[13px]"
				>
					{all.map((c) => {
						const isPicked = picked === c.id;
						const heldFor = held[c.id]?.session;
						const unsent = c.status === 'open' && !c.sink && heldFor === undefined;
						return (
							<li
								key={c.id}
								data-comment={c.id}
								className={cn(
									'flex flex-col gap-2 px-4 py-2.5',
									isPicked && 'bg-[var(--bg-raised)]'
								)}
							>
								<button
									type="button"
									aria-expanded={isPicked}
									onClick={() => onPick(isPicked ? null : c.id)}
									className="flex w-full items-start gap-3 rounded-[var(--radius-sm)] text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
								>
									<span className="w-5 shrink-0 font-semibold tabular-nums">{c.n}</span>
									<span className="flex min-w-0 flex-1 flex-col gap-0.5">
										<span
											className={cn(
												'text-foreground [overflow-wrap:anywhere]',
												!isPicked && 'line-clamp-2'
											)}
										>
											{c.text}
										</span>
										<span className="text-xs text-muted-foreground">
											{standing(
												c,
												heldFor === undefined ? null : place(heldFor),
												missing.includes(c.id)
											)}
										</span>
									</span>
									<span className="shrink-0 text-xs text-muted-foreground">
										{ago(c.createdAt, now)}
									</span>
								</button>
								{(isPicked || unsent || heldFor !== undefined) && (
									<div className="flex flex-wrap gap-2 pl-8">
										{heldFor !== undefined && !mayNotSend && (
											<PanelButton
												kind="outline"
												disabled={busy === c.id}
												onClick={() => void send(c, { kind: 'copy' })}
											>
												Copy instead
											</PanelButton>
										)}
										{c.status !== 'resolved' && !mayNotSend && heldFor === undefined && (
											<PanelButton
												kind={unsent ? 'outline' : 'quiet'}
												disabled={busy === c.id}
												onClick={() => void send(c)}
											>
												{to.kind === 'copy'
													? 'Copy'
													: `${unsent ? 'Send' : 'Send again'} to ${placeName(to)}`}
											</PanelButton>
										)}
										{isPicked && !mayNotChange && (
											<PanelButton
												kind="quiet"
												onClick={() => {
													void letGo(c.id);
													void setStatus(c.id, c.status === 'resolved' ? 'open' : 'resolved');
												}}
											>
												{c.status === 'resolved' ? 'Reopen' : 'Mark as done'}
											</PanelButton>
										)}
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}
