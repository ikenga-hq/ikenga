import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ConversationView } from './conversation-view';

afterEach(cleanup);

describe('ConversationView', () => {
	it('keeps tool calls closed, showing what each one acted on', () => {
		const call = { id: 'a', name: 'Bash', summary: 'ls', input: '{}', output: null };
		const { container, rerender } = render(
			<ConversationView
				live
				items={[{ kind: 'tools', key: 't', calls: [{ ...call, state: 'pending' }] }]}
			/>
		);
		expect(container.querySelector('details')?.open).toBe(false);
		expect(container.querySelector('summary')?.textContent).toBe('Bashlsrunning');
		rerender(
			<ConversationView
				items={[{ kind: 'tools', key: 't', calls: [{ ...call, state: 'pending' }] }]}
			/>
		);
		expect(screen.getByText('no result')).toBeTruthy();
	});

	it('renders no raw HTML and loads no remote image', () => {
		const { container } = render(
			<ConversationView
				items={[
					{
						kind: 'assistant',
						key: 'a',
						text: '**bold**\n\n<img src="https://x.test/a.png"><script>1</script>\n\n![p](https://x.test/b.png)',
					},
				]}
			/>
		);
		expect(container.querySelector('strong')?.textContent).toBe('bold');
		expect(container.querySelector('img, script')).toBeNull();
	});
});
