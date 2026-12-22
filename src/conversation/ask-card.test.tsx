import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AskCard, isOutside } from './ask-card';
import type { Ask, Question } from './contract';
import { visible } from './parts';
import { QuestionCard } from './question-card';

afterEach(cleanup);

const ask = (over: Partial<Ask> = {}): Ask => ({
	id: 'r1',
	notificationId: 1,
	expiresAt: null,
	resolved: null,
	engine: 'claude-code',
	tool: 'Bash',
	kind: 'execute',
	target: 'git push && gh pr create',
	claim: 'Push the fix',
	diffs: [],
	...over,
});
const never = () => new Promise<void>(() => {});

describe('AskCard', () => {
	it('states the action, quotes the claim and shows the whole command', () => {
		const long = `echo ${'x'.repeat(4000)}; rm -rf ~`;
		render(<AskCard ask={ask({ target: long })} blocked={null} onDecide={never} />);
		expect(screen.getByRole('heading').textContent).toBe('Claude wants to run a command');
		expect(screen.getByText(long)).toBeTruthy();
		expect(screen.getByText('“Push the fix”')).toBeTruthy();
		expect(screen.queryByText(/always/i)).toBeNull();
	});

	it('decides once, and stays disabled until the answer is back', () => {
		const decide = vi.fn(never);
		render(<AskCard ask={ask()} blocked={null} onDecide={decide} />);
		fireEvent.click(screen.getByRole('button', { name: /Allow once/ }));
		fireEvent.click(screen.getByRole('button', { name: /Deny/ }));
		expect(decide.mock.calls).toEqual([[true]]);
		expect(screen.getByRole('button', { name: /Deny/ }).getAttribute('aria-disabled')).toBe('true');
	});

	it('says why a decision failed and lets the person try again', async () => {
		const decide = vi.fn().mockRejectedValue(new Error('conflict: Someone was faster.'));
		render(<AskCard ask={ask()} blocked={null} onDecide={decide} />);
		await act(async () => fireEvent.click(screen.getByRole('button', { name: /Deny/ })));
		expect(screen.getByRole('alert').textContent).toBe('Someone was faster.');
		expect(screen.getByRole('button', { name: /Deny/ }).getAttribute('aria-disabled')).toBeNull();
	});

	it('A and D answer the focused card only, and not behind a focused button', () => {
		const first = vi.fn(never);
		const second = vi.fn(never);
		render(
			<>
				<AskCard ask={ask()} blocked={null} onDecide={first} />
				<AskCard ask={ask({ id: 'r2' })} blocked={null} onDecide={second} />
				<textarea aria-label="Message" />
			</>
		);
		const press = (el: Element, key: string) => {
			act(() => (el as HTMLElement).focus());
			fireEvent.keyDown(el, { key, code: `Key${key.toUpperCase()}` });
		};
		press(screen.getByRole('textbox'), 'a');
		press(screen.getAllByRole('button', { name: /Allow/ })[0], 'd');
		expect(first).not.toHaveBeenCalled();
		press(document.querySelector('[data-request="r1"]')!, 'a');
		expect(first.mock.calls).toEqual([[true]]);
		expect(second).not.toHaveBeenCalled();
		press(document.querySelector('[data-request="r2"]')!, 'd');
		expect(second.mock.calls).toEqual([[false]]);
	});

	it('is read-only with a reason', () => {
		render(<AskCard ask={ask()} blocked="This device can’t approve" onDecide={never} />);
		expect(screen.getByText('This device can’t approve')).toBeTruthy();
		expect(screen.queryByRole('button')).toBeNull();
		expect(document.querySelector('[data-open-request]')).toBeNull();
	});

	it('says who answered first, keeps the place, and that this answer was not used', () => {
		const { rerender } = render(<AskCard ask={ask()} blocked={null} onDecide={never} />);
		const allow = screen.getByRole('button', { name: /Allow once/ });
		act(() => allow.focus());
		fireEvent.click(allow);
		const by = { via: 'device', name: 'Pixel 9' };
		rerender(
			<AskCard
				ask={ask({ resolved: { outcome: 'denied', by, at: Date.now() } })}
				blocked={null}
				onDecide={never}
			/>
		);
		const card = document.querySelector('[data-request]')!;
		expect(card.textContent).toMatch(/^Denied git push && gh pr create, from Pixel 9, /);
		expect(card.textContent).toContain('Your “Allow once” arrived too late and was not used.');
		expect(document.activeElement).toBe(card);
	});

	it('an expired one was not allowed', () => {
		const resolved = { outcome: 'expired', by: null, at: Date.now() };
		render(<AskCard ask={ask({ resolved })} blocked={null} onDecide={never} />);
		expect(document.body.textContent).toMatch(/^Not allowed: .*because nobody answered in time/);
	});

	it('shows a change whole and says when a file is outside the project', () => {
		render(
			<AskCard
				ask={ask({
					kind: 'edit',
					target: '/home/a/.ssh/config',
					cwd: '/home/a/app',
					diffs: [{ path: '/home/a/.ssh/config', oldText: 'a\nno', newText: 'a\nyes' }],
				})}
				blocked={null}
				onDecide={never}
			/>
		);
		expect(screen.getByRole('heading').textContent).toBe(
			'Claude wants to edit a file outside the project'
		);
		expect(document.querySelector('.cvw-diff .del code')?.textContent).toBe('Removed: no');
		expect(document.querySelector('.cvw-diff .add code')?.textContent).toBe('Added: yes');
	});

	it('judges folders by whole names', () => {
		expect(isOutside('/a/app2/x', '/a/app')).toBe(true);
		expect(isOutside('/a/app/x', '/a/app/')).toBe(false);
		expect(isOutside('/a/app/../x', '/a/app')).toBe(true);
		expect(isOutside('src/x', '/a/app')).toBe(false);
	});

	it('shows characters that would hide or reorder a command', () => {
		expect(visible('ls \u202Etxt\u200b\r\nok\tx')).toBe('ls \\u{202E}txt\\u{200B}\nok\tx');
	});
});

describe('QuestionCard', () => {
	const question = (over: Partial<Question> = {}): Question => ({
		id: 'q1',
		notificationId: 2,
		expiresAt: null,
		resolved: null,
		engine: 'claude-code',
		questions: [
			{ question: 'Which one?', options: [{ label: 'This' }, { label: 'Every' }] },
			{ question: 'Which days?', multiSelect: true, options: [{ label: 'Mon' }, { label: 'Tue' }] },
		],
		...over,
	});
	const own = () => screen.getAllByRole('textbox') as HTMLTextAreaElement[];

	it('sends nothing until Send answer, and asks for what is missing', () => {
		const answer = vi.fn();
		render(<QuestionCard question={question()} blocked={null} onAnswer={answer} />);
		fireEvent.click(screen.getByRole('radio', { name: 'This' }));
		expect(answer).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
		expect(answer).not.toHaveBeenCalled();
		expect(screen.getByRole('alert')).toBeTruthy();
		expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: 'Mon' }));

		fireEvent.click(screen.getByRole('checkbox', { name: 'Tue' }));
		fireEvent.click(screen.getByRole('checkbox', { name: 'Mon' }));
		fireEvent.change(own()[1], { target: { value: 'and Sunday' } });
		fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
		fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
		expect(answer.mock.calls).toEqual([
			[{ 'Which one?': 'This', 'Which days?': ['Tue', 'Mon', 'and Sunday'] }],
		]);
	});

	it('own words replace a single choice, and the other way round', () => {
		render(<QuestionCard question={question()} blocked={null} onAnswer={vi.fn()} />);
		const radio = screen.getByRole('radio', { name: 'This' }) as HTMLInputElement;
		fireEvent.click(radio);
		fireEvent.change(own()[0], { target: { value: 'Neither' } });
		expect(radio.checked).toBe(false);
		fireEvent.click(radio);
		expect(own()[0].value).toBe('');
	});

	it('says what was answered elsewhere, and that this answer was not used', () => {
		const one = { questions: [question().questions[0]] };
		const { rerender } = render(
			<QuestionCard question={question(one)} blocked={null} onAnswer={vi.fn()} />
		);
		fireEvent.click(screen.getByRole('radio', { name: 'This' }));
		fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
		const resolved = { outcome: 'answered', by: { via: 'device', name: 'Pixel 9' }, at: 1 };
		rerender(
			<QuestionCard
				question={question({ ...one, resolved, answers: { 'Which one?': 'Every' } })}
				blocked={null}
				onAnswer={vi.fn()}
			/>
		);
		const text = document.querySelector('[data-request]')?.textContent;
		expect(text).toContain('Answered, from Pixel 9');
		expect(text).toContain('Which one? Every');
		expect(text).toContain('arrived too late');
	});
});
