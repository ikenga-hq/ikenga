// The key for GitHub: connecting it, replacing it and taking it away.

import { useRef, useState } from 'react';

import { type KeyKind, PastedKey } from '@/components/pasted-key';
import { PanelButton } from '@/components/ui/panel-button';
import { GITHUB_TOKENS_URL, KEY_REFUSED, readGithubKey } from '@/lib/services';
import {
	type ServiceKeyRefusal,
	type Services,
	serviceConnect,
	serviceDisconnect,
	serviceKeyTest,
} from '@/lib/tauri-cmd';
import { openExternalUrl } from '@/lib/transport/shims';
import { ConfirmDialog, FIELD_ERROR } from '@/shell/people/parts';
import { Sheet, useChange } from '@/shell/people/sheet';
import { errorText } from '@/shell/settings/section';

const GITHUB: KeyKind<ServiceKeyRefusal> = {
	label: 'Access token from GitHub',
	hint: 'It’s tested as soon as you paste it. The test changes nothing on GitHub.',
	testing: 'Testing it with GitHub…',
	read: readGithubKey,
	test: async (key) => {
		const said = await serviceKeyTest(key);
		if (said.ok) return { is: 'works', last4: said.last4, whose: `It belongs to ${said.account}.` };
		return said.reason === 'unreachable'
			? { is: 'unknown', why: KEY_REFUSED.unreachable }
			: { is: 'wrong', reason: said.reason };
	},
	wrong: (reason) => KEY_REFUSED[reason],
};

export interface Done {
	onClose: () => void;
	onDone: (data: Services, said: string) => void;
}

/** Connects GitHub, or puts a new key in place of `last4`. */
export function PasteKey({ last4, onClose, onDone }: Done & { last4: string | null }) {
	const held = useRef<string | null>(null);
	const [works, setWorks] = useState(false);
	const { busy, error, run } = useChange<Services>(
		onDone,
		last4 === null ? 'GitHub wasn’t connected.' : 'The key wasn’t replaced.'
	);
	return (
		<Sheet
			state={last4 === null ? 'github-connect' : 'github-replace'}
			title={last4 === null ? 'Connect GitHub' : 'Replace the GitHub key'}
			about={
				last4 === null
					? 'One key for your organization. Ikenga keeps it on the server and adds it when someone you allow asks for something. Nobody sees it.'
					: `The new key takes the place of the one that ends in ${last4}. Who can use it stays the same.`
			}
			act={last4 === null ? 'Connect GitHub' : 'Replace the key'}
			acting={last4 === null ? 'Connecting…' : 'Replacing…'}
			busy={busy}
			error={error}
			ready={works}
			onClose={onClose}
			onSubmit={() => {
				const key = held.current;
				if (!key || !works) return;
				void run(
					async () => {
						const next = await serviceConnect(key);
						held.current = null;
						return next;
					},
					last4 === null ? 'GitHub is connected.' : 'The key was replaced.'
				);
			}}
		>
			{last4 === null && (
				<div className="flex flex-col items-start gap-2.5">
					<p className="m-0">
						On GitHub, make a fine-grained token. Choose only the projects your team should reach
						from here, and what the token may do there. Nobody can do more than that through Ikenga.
					</p>
					<OpenTokens />
				</div>
			)}
			<PastedKey kind={GITHUB} held={held} disabled={busy} onWorks={setWorks} />
			<p className="m-0 text-muted-foreground">
				{last4 === null
					? 'On GitHub, everything done with it shows as done by the account the token belongs to.'
					: 'Ikenga erases the old key here. Delete it on GitHub too, if nothing else uses it.'}
			</p>
		</Sheet>
	);
}

function OpenTokens() {
	const [error, setError] = useState<string | null>(null);
	return (
		<>
			<PanelButton
				kind="outline"
				onClick={() => {
					setError(null);
					void openExternalUrl(GITHUB_TOKENS_URL).catch((e) => setError(errorText(e)));
				}}
			>
				Open tokens on GitHub
			</PanelButton>
			{error && (
				<p role="alert" className={FIELD_ERROR}>
					Couldn’t open it: {error}
				</p>
			)}
		</>
	);
}

export function Disconnect({ onClose, onDone }: Done) {
	const { busy, error, run } = useChange<Services>(onDone, 'GitHub is still connected.');
	return (
		<ConfirmDialog
			open
			state="github-disconnect"
			title="Disconnect GitHub?"
			keep="Keep it connected"
			act="Disconnect"
			acting="Disconnecting…"
			busy={busy}
			error={error}
			byPerson
			onClose={onClose}
			onConfirm={() => void run(serviceDisconnect, 'GitHub is disconnected.')}
		>
			<p className="m-0">
				People and agents can’t use GitHub through Ikenga from then on. Changes that wait for an
				answer are dropped.
			</p>
			<p className="m-0 text-muted-foreground">
				Who can use it is kept, for when you connect it again.
			</p>
			<p className="m-0 text-muted-foreground">
				Ikenga erases the key here. It still works on GitHub until you delete it there.
			</p>
		</ConfirmDialog>
	);
}
