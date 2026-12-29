// The answer to "may it do this on GitHub?" and "may I have access?". The same
// on the GitHub page, under Needs you, on Home and on the phone.
//
// All of what would be sent is read first and shown whole: nobody should allow
// a change they were only shown the start of. Only a person can press these
// (`personOnly`), and there is no one-key answer.

import { type ReactNode, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { refusal } from '@/lib/ai-accounts';
import { personOnly } from '@/lib/person-only';
import { keepServices, useServiceRequest } from '@/lib/queries/services';
import { cameOfIt, grantWords, isMore, levelName } from '@/lib/services';
import { type ServiceAnswer as Answer, type ServiceRequest, serviceAnswer } from '@/lib/tauri-cmd';
import { RequestText } from '@/shell/notifications/request-text';

const SMALL = 'm-0 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]';

export function ServiceAnswer({
	requestId,
	about,
	touch,
	onAnswered,
	onChange,
	children,
}: {
	requestId: string;
	/** Who asks, for a screen reader: several of these can be on one page. */
	about: string;
	/** Buttons sized for a finger. */
	touch?: boolean;
	onAnswered?: () => void;
	/** Give something else than what was asked for. */
	onChange?: (request: ServiceRequest) => void;
	/** After the answers: a way to the whole page. */
	children?: ReactNode;
}) {
	const request = useServiceRequest(requestId);
	const root = useRef<HTMLDivElement>(null);
	const [sending, setSending] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	/** "Always" is asked about once more. */
	const [always, setAlways] = useState(false);
	const ask = request.data;

	async function answer(is: Answer, words: string) {
		if (sending) return;
		// The pressed button is about to be replaced by words: hold the place.
		root.current?.parentElement?.closest<HTMLElement>('[tabindex]')?.focus({ preventScroll: true });
		setSending(words);
		setError(null);
		try {
			keepServices(await serviceAnswer(requestId, is));
			onAnswered?.();
			await request.refetch();
		} catch (e) {
			// Stays, with the reason: it may have been answered elsewhere.
			setError(refusal(e).message);
			void request.refetch();
		} finally {
			setSending(null);
			setAlways(false);
		}
	}

	const row = cn(
		'flex flex-wrap items-center gap-2',
		touch && '[&>button]:h-11 [&>button]:text-[15px]'
	);
	if (!ask) {
		return request.isPending ? (
			<div className={row}>
				<p role="status" className="m-0 flex h-8 items-center text-[13px] text-muted-foreground">
					Reading the whole request…
				</p>
				{children}
			</div>
		) : (
			<div className="flex flex-col gap-2">
				<p role="alert" className="m-0 text-xs text-[var(--danger-text)] [overflow-wrap:anywhere]">
					Couldn’t read the whole request, so it can’t be answered here yet.{' '}
					{refusal(request.error).message}
				</p>
				<div className={row}>
					<PanelButton kind="outline" onClick={() => void request.refetch()}>
						Try again
					</PanelButton>
					{children}
				</div>
			</div>
		);
	}

	const use = ask.kind === 'use';
	return (
		// biome-ignore lint/a11y/useSemanticElements: a fieldset can't be a flex box everywhere
		<div
			ref={root}
			role="group"
			aria-label={`Answer for ${about}`}
			data-service-request={ask.state}
			className="flex min-w-0 flex-col gap-2"
		>
			{use ? <WhatIsSent ask={ask} /> : <WhatIsAsked ask={ask} />}
			{error && (
				<p role="alert" className="m-0 text-xs text-[var(--danger-text)] [overflow-wrap:anywhere]">
					Not done: {error}
				</p>
			)}
			{sending || ask.state !== 'waiting' ? (
				<p
					role="status"
					className="m-0 flex min-h-8 items-center text-[13px] text-muted-foreground [overflow-wrap:anywhere]"
				>
					{sending ?? cameOfIt(ask)}
				</p>
			) : !ask.can_answer ? (
				<div className={row}>
					<p className="m-0 text-[13px] text-muted-foreground">Waiting for the owner to answer.</p>
					{children}
				</div>
			) : always ? (
				<>
					<p className="m-0 text-[13px] text-foreground [overflow-wrap:anywhere]">
						From now on, {ask.agent_name ?? 'runs without a name'} can {ask.always_words} in{' '}
						{ask.repo} without asking. This change is made too. You can end it on the GitHub page.
					</p>
					<div className={row}>
						<PanelButton
							{...personOnly}
							kind="primary"
							data-service-answer="always"
							onClick={() => void answer('always', 'Allowing…')}
						>
							Allow from now on
						</PanelButton>
						<PanelButton
							kind="outline"
							// The button that had focus is gone, and this one is safe.
							autoFocus
							onClick={() => {
								setAlways(false);
								requestAnimationFrame(() =>
									root.current?.querySelector<HTMLElement>('[data-service-always]')?.focus()
								);
							}}
						>
							Back
						</PanelButton>
					</div>
				</>
			) : (
				<div className={row}>
					<PanelButton
						{...personOnly}
						kind="primary"
						data-service-answer={use ? 'once' : 'give'}
						onClick={() =>
							void (use ? answer('once', 'Allowing…') : answer('give', 'Giving access…'))
						}
					>
						{use ? 'Allow once' : 'Give this access'}
					</PanelButton>
					<PanelButton
						{...personOnly}
						kind="outline"
						data-service-answer="deny"
						onClick={() => void answer('deny', use ? 'Denying…' : 'Saving…')}
					>
						{use ? 'Deny' : 'Not now'}
					</PanelButton>
					{use && ask.can_always && ask.repo && (
						<PanelButton kind="quiet" data-service-always="" onClick={() => setAlways(true)}>
							Always for this project
						</PanelButton>
					)}
					{!use && onChange && (
						<PanelButton kind="quiet" onClick={() => onChange(ask)}>
							Change it first
						</PanelButton>
					)}
					{children}
				</div>
			)}
		</div>
	);
}

function WhatIsSent({ ask }: { ask: ServiceRequest }) {
	return (
		<>
			<RequestText
				text={[`${ask.method ?? ''} ${ask.path ?? ''}`.trim(), ask.body]
					.filter(Boolean)
					.join('\n\n')}
			/>
			<p className={SMALL}>
				Ikenga adds the key itself.{' '}
				{ask.agent_name ? `${ask.agent_name} doesn’t see it.` : 'The run doesn’t see it.'}
				{ask.deletes && (
					<span className="text-foreground">
						{' '}
						What this deletes can’t be brought back by Ikenga.
					</span>
				)}
			</p>
		</>
	);
}

function WhatIsAsked({ ask }: { ask: ServiceRequest }) {
	const { would, person_level: theirs } = ask;
	return (
		<>
			{ask.reason && <RequestText text={ask.reason} />}
			{would && (
				<p className={SMALL}>
					Would allow: <span className="text-foreground">{grantWords(would)}</span>.
					{would.ends_at === null && ' It has no end date.'}
				</p>
			)}
			{ask.agent_id && would && (theirs === null || isMore(would.level, theirs)) && (
				<p className={SMALL}>
					{theirs === null
						? `${ask.person_name} has no access there, so ${ask.agent_name ?? 'the agent'} can’t use it until they do.`
						: `${ask.person_name} has “${levelName(theirs)}” there, and an agent never has more than its person.`}
				</p>
			)}
		</>
	);
}
