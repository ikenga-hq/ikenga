// A token from someone's Claude plan was pasted where a Console key goes.

import { useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import { CONSOLE_KEYS_URL } from '@/lib/ai-accounts';
import { openExternalUrl } from '@/lib/transport/shims';
import { FIELD_ERROR, Note } from '@/shell/people/parts';
import { errorText } from '@/shell/settings/section';

export function OpenConsole({ label = 'Open the Claude Console' }: { label?: string }) {
	const [error, setError] = useState<string | null>(null);
	return (
		<>
			<PanelButton
				kind="outline"
				onClick={() => {
					setError(null);
					void openExternalUrl(CONSOLE_KEYS_URL).catch((e) => setError(errorText(e)));
				}}
			>
				{label}
			</PanelButton>
			{error && (
				<p role="alert" className={FIELD_ERROR}>
					Couldn’t open it: {error}
				</p>
			)}
		</>
	);
}

export function WrongToken({ onSignIn }: { onSignIn: () => void }) {
	return (
		<Note tone="warn" role="alert" title="This one can’t be shared">
			<p className="m-0">
				You pasted a token from a Claude subscription. It belongs to one person’s plan, and
				Anthropic doesn’t let another app keep it or pass it on. It wasn’t sent or saved.
			</p>
			<ul className="m-0 flex list-none flex-col gap-2.5 p-0 pt-3">
				<li className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
					<span className="min-w-0 flex-1 basis-52">
						<span className="block font-medium text-foreground">To share with everyone</span>
						Make a key in the Claude Console.
					</span>
					<OpenConsole />
				</li>
				<li className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
					<span className="min-w-0 flex-1 basis-52">
						<span className="block font-medium text-foreground">To use your own plan</span>
						Sign in to Claude Code as yourself.
					</span>
					<PanelButton kind="outline" onClick={onSignIn}>
						Sign in with Claude
					</PanelButton>
				</li>
			</ul>
		</Note>
	);
}
