// What `/remote-control` and `/chrome` do to a conversation (docs/chat/spec.md
// §5.8): the way to it from another device stays in sight while it is open.

import { ExternalLink, Smartphone } from 'lucide-react';

import { isExternalUrl, openExternalUrl } from '@/lib/transport/shims';
import type { SessionView } from './contract';
import { Btn } from './parts';

export function OpenLink({ url, className }: { url: string; className?: string }) {
	if (!isExternalUrl(url)) return null;
	return (
		<button
			type="button"
			className={className}
			title={url}
			onClick={() => void openExternalUrl(url).catch(() => {})}
		>
			Open {new URL(url).host}
			<ExternalLink size={12} aria-hidden="true" />
		</button>
	);
}

const SAYS = {
	connecting: 'Remote Control is connecting.',
	on: 'Remote Control is on: this conversation can be continued, and Claude’s requests answered, from claude.ai.',
	waiting: 'Remote Control is paused. It connects again with your next message.',
};

export function RemoteControl({ view, connected }: { view: SessionView; connected: boolean }) {
	const remote = view.reach?.remote_control;
	if (!remote) return null;
	return (
		<div className="cvw-remote" role="note">
			<Smartphone aria-hidden="true" />
			<span>{SAYS[remote.state]}</span>
			{remote.state === 'on' && remote.url && (
				<OpenLink url={remote.url} className="cvw-btn ghost" />
			)}
			{view.can?.set_mode && (
				<Btn off={!connected} onClick={() => view.actions.send('/remote-control', [])}>
					Turn off
				</Btn>
			)}
		</div>
	);
}
