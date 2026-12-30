// The permission modes, by the name the host has for them
// (`server::shared::acp_mode`), in the order they are offered.

/** Asks nothing. A person at the computer turns it on: in one conversation, or in
 *  Settings for those they start from then on (docs/chat/spec.md §5.4). */
export const SKIP = 'bypassPermissions';

export const MODES: Record<
	string,
	{
		label: string;
		detail: string;
		/** Beside the model's name, on a phone. */
		short?: string;
	}
> = {
	default: { label: 'Ask first', detail: 'Asks before it runs commands or edits files.' },
	auto: {
		label: 'Accept edits',
		detail: 'Edits files in this project without asking. Still asks for commands.',
	},
	// Claude's own `auto`. Not the one above, which had the name first.
	autoReview: {
		label: 'Auto',
		detail:
			'Works without asking. A second model checks risky steps and can stop them. It can miss some.',
	},
	plan: { label: 'Plan only', detail: 'Reads and plans. Changes nothing.' },
	[SKIP]: {
		label: 'Skip all permissions',
		short: 'Skip all',
		detail: 'Runs everything at once, also what deletes files or sends them out.',
	},
};

/** These answer later requests in advance. */
export const loosens = (mode: string) => mode !== 'default' && mode !== 'plan';

export const modeName = (mode: string) => MODES[mode]?.label ?? mode;

export const NOT_FROM_HERE =
	'Only on the computer that runs Ikenga, or signed in with your password.';
