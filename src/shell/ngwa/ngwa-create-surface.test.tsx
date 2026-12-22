import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NgwaCreateSurface } from './ngwa-create-surface';
import * as tauriCmd from '@/lib/tauri-cmd';
import { useCompanionStore } from '@/shell/companion/companion-store';

vi.mock('@/lib/tauri-cmd', () => ({
	pkgScaffold: vi.fn(),
}));

const NAME = 'release-notes';
const ABOUT = 'Turns merged work into notes people can read.';
/** The form, filled in as it has to be before anything can be created. */
function fill() {
	fireEvent.change(screen.getByTestId('input-slug'), { target: { value: NAME } });
	fireEvent.change(screen.getByTestId('input-description'), { target: { value: ABOUT } });
}
const preview = () => screen.getByTestId('ngwa-create-preview-col').textContent;

describe('Create', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useCompanionStore.getState().setDraft('');
		useCompanionStore.getState().setState('collapsed');
	});

	afterEach(() => {
		cleanup();
	});

	it('renders all 12 equipment kinds with Skill selected by default', () => {
		render(<NgwaCreateSurface />);

		// Verify 12 kinds are in the sidebar
		const kinds = [
			'artifact',
			'app',
			'tool',
			'engine',
			'sidecar',
			'skill',
			'agent',
			'command',
			'hook',
			'workflow',
			'schedule',
			'project',
		];

		for (const kind of kinds) {
			expect(screen.getByTestId(`kind-select-${kind}`)).toBeDefined();
		}

		// Skill is selected by default
		const skillBtn = screen.getByTestId('kind-select-skill');
		expect(skillBtn.getAttribute('aria-current')).toBe('true');

		// Check head file preview title in tri-pane preview
		expect(preview()).toContain('SKILL.md');
		expect(preview()).toContain('manifest.json');
	});

	it('switches kind and updates questions, chips, and previews', () => {
		render(<NgwaCreateSurface />);

		// Switch to Agent
		const agentBtn = screen.getByTestId('kind-select-agent');
		fireEvent.click(agentBtn);

		expect(agentBtn.getAttribute('aria-current')).toBe('true');
		expect(screen.getByText('What it does')).toBeDefined();
		expect(preview()).toContain('agent.md');
		expect(preview()).not.toContain('SKILL.md');
	});

	it('validates slug format and updates live manifest preview', () => {
		render(<NgwaCreateSurface />);

		const slugInput = screen.getByTestId('input-slug') as HTMLInputElement;

		fill();
		expect(preview()).toContain('io.royalti.release-notes');

		// Change slug to invalid format (e.g. spaces or uppercase become lower-hyphenated)
		fireEvent.change(slugInput, { target: { value: 'my release notes' } });
		expect(slugInput.value).toBe('my-release-notes');
		expect(preview()).toContain('io.royalti.my-release-notes');

		// Set to 1 character (invalid)
		fireEvent.change(slugInput, { target: { value: 'a' } });
		expect(slugInput.getAttribute('aria-invalid')).toBe('true');
		expect(screen.getByText('Change the name first.')).toBeDefined();

		const submitBtn = screen.getByTestId('scaffold-submit-btn') as HTMLButtonElement;
		expect(submitBtn.disabled).toBe(true);
	});

	it('validates description length threshold (>= 20 characters)', () => {
		render(<NgwaCreateSurface />);

		fill();
		const descInput = screen.getByTestId('input-description') as HTMLTextAreaElement;

		// Change description to < 20 chars
		fireEvent.change(descInput, { target: { value: 'Short desc' } });

		expect(screen.getByText('A little more: 10 more characters.')).toBeDefined();

		const submitBtn = screen.getByTestId('scaffold-submit-btn') as HTMLButtonElement;
		expect(submitBtn.disabled).toBe(true);

		// Change description to >= 20 chars
		fireEvent.change(descInput, {
			target: { value: 'This is a sufficiently long description that satisfies the threshold.' },
		});
		expect(screen.getByText('Agents read this to decide when to use it.')).toBeDefined();
		expect(submitBtn.disabled).toBe(false);
	});

	it('toggles scope between personal and project', () => {
		render(<NgwaCreateSurface />);

		fill();
		const personalBtn = within(screen.getByTestId('scope-personal-btn')).getByRole('radio');
		const projectBtn = within(screen.getByTestId('scope-project-btn')).getByRole('radio');

		// Click personal
		fireEvent.click(personalBtn);
		expect(preview()).toContain('~/.claude/skills/release-notes/');

		// Click project
		fireEvent.click(projectBtn);
		expect(preview()).toContain('this project/.claude/skills/release-notes/');
		expect(preview()).not.toContain('~/');
	});

	it('toggles capability chips and reflects in head file preview', () => {
		render(<NgwaCreateSurface />);

		const bashChip = screen.getByTestId('chip-Bash');
		fireEvent.click(bashChip); // select Bash

		// Bash should now be in the allowed-tools in the preview pane
		const previewCol = screen.getByTestId('ngwa-create-preview-col');
		expect(previewCol.textContent).toContain('Bash');
	});

	it('calls pkgScaffold on submit and shows success banner', async () => {
		vi.mocked(tauriCmd.pkgScaffold).mockResolvedValueOnce({
			ok: true,
			kind: 'skill',
			slug: 'release-notes',
			targetPath: '/path/to/project/.claude/skills/release-notes/SKILL.md',
			targetFolder: '/path/to/project/.claude/skills/release-notes',
			filesWritten: ['SKILL.md', 'manifest.json', 'package.json'],
		});

		const onCreated = vi.fn();
		render(<NgwaCreateSurface onCreated={onCreated} />);
		fill();

		const submitBtn = screen.getByTestId('scaffold-submit-btn') as HTMLButtonElement;
		expect(submitBtn.disabled).toBe(false);

		fireEvent.click(submitBtn);

		await waitFor(() => {
			expect(tauriCmd.pkgScaffold).toHaveBeenCalledWith(
				expect.objectContaining({
					kind: 'skill',
					slug: 'release-notes',
					authorName: 'Royalti',
				})
			);
			expect(screen.getByTestId('scaffold-success-banner')).toBeDefined();
		});
		// The list is read again, and the form is ready for another.
		expect(onCreated).toHaveBeenCalledTimes(1);
		expect((screen.getByTestId('input-slug') as HTMLInputElement).value).toBe('');
	});

	it('calls pkgScaffold and stages brief in Companion store when clicking Scaffold + brief a Chi (WP-26)', async () => {
		vi.mocked(tauriCmd.pkgScaffold).mockResolvedValueOnce({
			ok: true,
			kind: 'skill',
			slug: 'release-notes',
			targetPath: '/path/to/project/.claude/skills/release-notes/SKILL.md',
			targetFolder: '/path/to/project/.claude/skills/release-notes',
			filesWritten: ['SKILL.md', 'manifest.json', 'package.json'],
		});

		render(<NgwaCreateSurface />);
		fill();

		const briefBtn = screen.getByTestId('scaffold-brief-btn');
		fireEvent.click(briefBtn);

		await waitFor(() => {
			expect(tauriCmd.pkgScaffold).toHaveBeenCalled();
		});

		// Verify Companion store has dispatch draft populated, state expanded, and focus pending
		const storeState = useCompanionStore.getState();
		expect(storeState.state).toBe('expanded');
		expect(storeState.focusPending).toBe(true);
		expect(storeState.draft).toContain('Brief for newly scaffolded Skill "release-notes"');
		expect(storeState.draft).toContain('<!-- ikenga:auto -->');
	});

	it('starts empty, so nothing made up can be created by mistake, and says what is missing', () => {
		render(<NgwaCreateSurface />);
		const submit = screen.getByTestId('scaffold-submit-btn') as HTMLButtonElement;
		expect((screen.getByTestId('input-slug') as HTMLInputElement).value).toBe('');
		expect(submit.disabled).toBe(true);
		expect(screen.getByText('Give it a name first.')).toBeDefined();
		fireEvent.change(screen.getByTestId('input-slug'), { target: { value: NAME } });
		expect(screen.getByText('Say what it does first.')).toBeDefined();
	});

	it('a name you already have is refused, with a way to that one', () => {
		const onOpenItem = vi.fn();
		render(
			<NgwaCreateSurface
				taken={[
					{ id: `skill:personal:${NAME}`, kind: 'skill', name: NAME },
					{ id: 'agent:personal:other', kind: 'agent', name: 'other' },
				]}
				onOpenItem={onOpenItem}
			/>
		);
		fill();
		expect((screen.getByTestId('scaffold-submit-btn') as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(screen.getByRole('button', { name: 'open that one' }));
		expect(onOpenItem).toHaveBeenCalledWith(`skill:personal:${NAME}`);
		// An agent of that name is another thing.
		fireEvent.click(screen.getByTestId('kind-select-agent'));
		expect((screen.getByTestId('scaffold-submit-btn') as HTMLButtonElement).disabled).toBe(false);
	});

	it('when it couldn’t be created it says so and keeps what you typed', async () => {
		vi.mocked(tauriCmd.pkgScaffold).mockRejectedValueOnce(new Error('disk full'));
		render(<NgwaCreateSurface />);
		fill();
		fireEvent.click(screen.getByTestId('scaffold-submit-btn'));
		expect(await screen.findByText('disk full')).toBeDefined();
		expect((screen.getByTestId('input-slug') as HTMLInputElement).value).toBe(NAME);
	});
});
