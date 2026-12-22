// A question from the engine (docs/chat/spec.md §7; design decision 7). Two
// steps: choose, then "Send answer", so a stray tap decides nothing.
import { Info, Lock } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import { cn } from '@/components/ui/utils';
import type { Answers, QuestionCardProps } from './contract';
import { Btn, byline, engineName, visible, Waiting } from './parts';

interface Draft {
	picked: string[];
	own: string;
}
const EMPTY: Draft = { picked: [], own: '' };

function toAnswer(draft: Draft, several: boolean): string | string[] | null {
	const own = draft.own.trim();
	if (!several) return own || draft.picked[0] || null;
	const all = own ? [...draft.picked, own] : draft.picked;
	return all.length ? all : null;
}

/** As the server writes it into the log. */
const asText = (a: string | string[] | undefined) => (Array.isArray(a) ? a.join(', ') : (a ?? ''));

export function QuestionCard({ question, blocked, onAnswer, touch }: QuestionCardProps) {
	const { questions, resolved } = question;
	const root = useRef<HTMLFormElement & HTMLElement>(null);
	const id = useId();
	const [drafts, setDrafts] = useState<Record<number, Draft>>({});
	const [sent, setSent] = useState<Answers | null>(null);
	const [missing, setMissing] = useState<number | null>(null);
	const who = engineName(question.engine);
	const live = !resolved && !blocked;

	// `onAnswer` can't say that it failed. If nothing comes back, offer it again.
	useEffect(() => {
		if (!sent || resolved) return;
		const timer = setTimeout(() => setSent(null), 5_000);
		return () => clearTimeout(timer);
	}, [sent, resolved]);

	const focused = useRef(false);
	useEffect(() => {
		if (resolved && focused.current) {
			focused.current = false;
			root.current?.focus({ preventScroll: true });
		}
	}, [resolved]);

	if (resolved) {
		const answered = resolved.outcome === 'answered';
		const given = question.answers ?? (answered ? sent : null);
		const late =
			sent &&
			(!answered ||
				questions.some((q) => asText(given?.[q.question]) !== asText(sent[q.question])));
		return (
			<section
				ref={root}
				tabIndex={-1}
				aria-label="Question, closed"
				className={cn('cvw-need done', touch && 'cvw-touch')}
				data-request={question.id}
			>
				<p className="cvw-done">
					{answered ? 'Answered' : 'Closed without an answer'}
					{byline(resolved.by, resolved.at)}
				</p>
				{questions.map((q) => (
					<p key={q.question} className="cvw-asked">
						{visible(q.question)}
						{given?.[q.question] !== undefined && (
							<strong> {visible(asText(given[q.question]))}</strong>
						)}
					</p>
				))}
				{late && (
					<p className="cvw-why">
						<Info aria-hidden="true" />
						<span>Your answer arrived too late and was not used.</span>
					</p>
				)}
			</section>
		);
	}

	const change = (i: number, to: (d: Draft) => Draft) => {
		setMissing(null);
		setDrafts((all) => ({ ...all, [i]: to(all[i] ?? EMPTY) }));
	};

	const submit = () => {
		if (!live || sent) return;
		const answers: Answers = {};
		for (const [i, q] of questions.entries()) {
			const answer = toAnswer(drafts[i] ?? EMPTY, Boolean(q.multiSelect));
			if (answer === null) {
				setMissing(i);
				root.current
					?.querySelectorAll('fieldset')
					[i]?.querySelector<HTMLElement>('input, textarea')
					?.focus();
				return;
			}
			answers[q.question] = answer;
		}
		setSent(answers);
		onAnswer(answers);
	};

	const title =
		questions.length > 1 ? `${who} has ${questions.length} questions` : `${who} has a question`;
	return (
		<form
			ref={root}
			tabIndex={-1}
			aria-labelledby={`${id}h`}
			aria-busy={sent !== null}
			className={cn('cvw-need', touch && 'cvw-touch')}
			data-request={question.id}
			data-open-request={live ? '' : undefined}
			onFocus={() => {
				focused.current = true;
			}}
			onBlur={(e) => {
				focused.current = e.currentTarget.contains(e.relatedTarget);
			}}
			onSubmit={(e) => {
				e.preventDefault();
				submit();
			}}
		>
			<h3 id={`${id}h`}>{title}</h3>
			{questions.map((q, i) => {
				const draft = drafts[i] ?? EMPTY;
				const several = Boolean(q.multiSelect);
				return (
					<fieldset
						key={q.question}
						disabled={!live || sent !== null}
						aria-describedby={missing === i ? `${id}m` : undefined}
					>
						<legend>{visible(q.question)}</legend>
						{several && <p className="cvw-asked">Pick one or more.</p>}
						{q.options.map((o) => (
							<label key={o.label} className="cvw-opt">
								<input
									type={several ? 'checkbox' : 'radio'}
									name={`${id}q${i}`}
									value={o.label}
									checked={draft.picked.includes(o.label)}
									onChange={(e) => {
										const on = e.target.checked;
										change(i, (d) =>
											several
												? {
														...d,
														picked: on
															? [...d.picked, o.label]
															: d.picked.filter((p) => p !== o.label),
													}
												: { picked: [o.label], own: '' }
										);
									}}
								/>
								<span>
									{visible(o.label)}
									{o.description && <small>{visible(o.description)}</small>}
								</span>
							</label>
						))}
						<textarea
							className="cvw-own"
							rows={1}
							aria-label={
								several ? 'Add an answer in your own words' : 'Or answer in your own words'
							}
							placeholder={
								several ? 'Add an answer in your own words' : 'Or answer in your own words'
							}
							value={draft.own}
							onChange={(e) => {
								const own = e.target.value;
								// One answer: writing your own replaces the choice.
								change(i, (d) => ({ picked: several || !own.trim() ? d.picked : [], own }));
							}}
							onKeyDown={(e) => {
								if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
									e.preventDefault();
									submit();
								}
							}}
						/>
						{missing === i && (
							<p id={`${id}m`} className="cvw-why bad" role="alert">
								<Info aria-hidden="true" />
								<span>Pick a choice or write an answer first.</span>
							</p>
						)}
					</fieldset>
				);
			})}
			{question.askedAt && (
				<dl className="cvw-facts">
					<dt>Waiting</dt>
					<dd>
						<Waiting since={question.askedAt} />
					</dd>
				</dl>
			)}
			{blocked ? (
				<p className="cvw-why">
					<Lock aria-hidden="true" />
					<span>{blocked}</span>
				</p>
			) : (
				<div className="cvw-acts">
					<Btn type="submit" look="main" off={sent !== null}>
						Send answer
					</Btn>
				</div>
			)}
		</form>
	);
}
