// A token from someone's own plan was pasted where a key to share goes.

import { useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import type { AiService } from '@/lib/ai-accounts';
import { openExternalUrl } from '@/lib/transport/shims';
import { FIELD_ERROR, Note } from '@/shell/people/parts';
import { errorText } from '@/shell/settings/section';

export function OpenKeys({ service }: { service: AiService }) {
	const [error, setError] = useState<string | null>(null);
	return (
		<>
			<PanelButton
				kind="outline"
				onClick={() => {
					setError(null);
					void openExternalUrl(service.keysUrl).catch((e) => setError(errorText(e)));
				}}
			>
				{service.openKeys}
			</PanelButton>
			{error && (
				<p role="alert" className={FIELD_ERROR}>
					Couldn’t open it: {error}
				</p>
			)}
		</>
	);
}

export const signInWords = (service: AiService) =>
	service.id === 'anthropic' ? 'Sign in with Claude' : `Sign in to ${service.program}`;

export function WrongToken({
	service,
	onSignIn,
}: {
	service: AiService;
	onSignIn: (() => void) | null;
}) {
	const claude = service.id === 'anthropic';
	return (
		<Note tone="warn" role="alert" title="This one can’t be shared">
			<p className="m-0">
				{claude
					? 'You pasted a token from a Claude subscription. It belongs to one person’s plan, and Anthropic doesn’t let another app keep it or pass it on.'
					: `You pasted a token from somebody’s own ${service.program} sign-in. It belongs to that one person.`}{' '}
				It wasn’t sent or saved.
			</p>
			<ul className="m-0 flex list-none flex-col gap-2.5 p-0 pt-3">
				<li className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
					<span className="min-w-0 flex-1 basis-52">
						<span className="block font-medium text-foreground">To share with everyone</span>
						Make a key {service.at}.
					</span>
					<OpenKeys service={service} />
				</li>
				<li className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
					<span className="min-w-0 flex-1 basis-52">
						<span className="block font-medium text-foreground">To use your own plan</span>
						Sign in to {service.installed} as yourself.
					</span>
					{onSignIn && (
						<PanelButton kind="outline" onClick={onSignIn}>
							{signInWords(service)}
						</PanelButton>
					)}
				</li>
			</ul>
		</Note>
	);
}
