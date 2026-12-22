// Settings › Services: the tools agents and other apps use to drive this
// window. Its path and set-up text are copied, not read, so they sit behind
// two buttons.

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { copyText } from '@/lib/clipboard';
import { iykeMcpInfo, isRemoteWebSession } from '@/lib/tauri-cmd';
import { SettingsRow, State } from '@/shell/settings/section';

export const DESKTOP_ONLY_IYKE_MCP =
	'Only in the desktop app. These tools run beside it; open Settings there to copy their path.';

/** What Claude Desktop, Cursor and other apps put in their own settings. */
export function iykeSetupText(path: string): string {
	return JSON.stringify({ mcpServers: { iyke: { command: path, args: [] } } }, null, 2);
}

export function IykeToolsRow() {
	// A browser session's tools live on the server's computer, and it doesn't
	// say where: don't ask.
	const remote = isRemoteWebSession();
	const info = useQuery({
		queryKey: ['iyke-mcp-info'],
		queryFn: iykeMcpInfo,
		staleTime: 30_000,
		enabled: !remote,
	});
	const [copied, setCopied] = useState<'path' | 'setup' | null>(null);
	const path = info.data?.path;

	async function copy(what: 'path' | 'setup', text: string) {
		if (!(await copyText(text))) return;
		setCopied(what);
		setTimeout(() => setCopied(null), 1500);
	}

	let desc = 'Lets agents drive this window, and lets other apps such as Cursor do the same.';
	if (remote) desc = DESKTOP_ONLY_IYKE_MCP;
	else if (info.isLoading) desc = 'Finding them…';
	else if (!path) desc = 'Couldn’t find them. Check that Ikenga was installed the usual way.';
	else if (!info.data?.present) desc = 'They aren’t part of this copy of Ikenga.';

	return (
		<SettingsRow anchor="iyke-tools" label="Iyke tools" desc={desc}>
			{!remote && path && info.data?.present && (
				<div className="flex flex-wrap items-center gap-2">
					<State tone="live">Ready</State>
					<Button variant="outline" size="sm" title={path} onClick={() => void copy('path', path)}>
						{copied === 'path' ? 'Copied' : 'Copy path'}
					</Button>
					<Button
						variant="outline"
						size="sm"
						onClick={() => void copy('setup', iykeSetupText(path))}
					>
						{copied === 'setup' ? 'Copied' : 'Copy set-up text'}
					</Button>
				</div>
			)}
		</SettingsRow>
	);
}
