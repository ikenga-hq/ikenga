// The terminal of the studio's session, shown in its first tab. While it is
// here, a pane that has it says so instead of showing it twice.

import { useTerminalStore } from '@/terminal/session-store';
import { SingleTerminal } from '@/terminal/single-terminal';

export function StudioTerminal({ terminalId }: { terminalId: string }) {
	const tab = useTerminalStore((s) => s.tabs.find((t) => t.id === terminalId));
	if (!tab || tab.status === 'exited' || tab.status === 'error') {
		return (
			<p className="p-4 text-[13px] text-muted-foreground">
				{tab?.exitCode != null
					? `This terminal has ended, with code ${tab.exitCode}.`
					: 'This terminal has ended.'}
			</p>
		);
	}
	return <SingleTerminal sessionId={terminalId} />;
}
