import { afterEach, describe, expect, it } from 'vitest';
import {
	type AgentActivity,
	forgetActivity,
	nextActivity,
	recordActivity,
	useAgentActivityStore,
} from './agent-activity';

const play = (events: [string, string | null, number][]) =>
	events.reduce<AgentActivity | undefined>(
		(a, [e, tool, at]) => nextActivity(a, e, tool, at),
		undefined
	);

afterEach(() => useAgentActivityStore.setState({ byTerminal: {} }));

describe('nextActivity', () => {
	it('works from the prompt to the stop, naming the tool only while in it', () => {
		expect(
			play([
				['UserPromptSubmit', null, 1],
				['PreToolUse', 'Bash', 5],
			])
		).toEqual({
			state: 'working',
			since: 1,
			heardAt: 5,
			tool: 'Bash',
		});
		expect(
			play([
				['UserPromptSubmit', null, 1],
				['PreToolUse', 'Bash', 5],
				['PostToolUse', 'Bash', 9],
			])
		).toMatchObject({ state: 'working', since: 1, tool: null });
		expect(
			play([
				['UserPromptSubmit', null, 1],
				['Stop', null, 9],
			])
		).toMatchObject({ state: 'idle', since: 9 });
	});

	it('starts a new turn at the next prompt', () => {
		expect(
			play([
				['UserPromptSubmit', null, 1],
				['Stop', null, 9],
				['UserPromptSubmit', null, 20],
			])
		).toMatchObject({
			state: 'working',
			since: 20,
		});
	});

	it('is idle at start, ended at end, and unmoved by events that say nothing', () => {
		expect(play([['SessionStart', null, 1]])).toMatchObject({ state: 'idle' });
		expect(
			play([
				['SessionStart', null, 1],
				['SessionEnd', null, 2],
			])
		).toMatchObject({ state: 'ended' });
		expect(play([['Notification', null, 1]])).toBeUndefined();
	});
});

it('keeps each terminal apart and forgets one that is gone', () => {
	recordActivity('a', 'UserPromptSubmit', null);
	recordActivity('b', 'SessionStart', null);
	forgetActivity('a');
	expect(Object.keys(useAgentActivityStore.getState().byTerminal)).toEqual(['b']);
});
