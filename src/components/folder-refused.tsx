// A folder that isn't on the list of folders Ikenga may open ("Folders you can
// open" in Settings), with the way to put it there. In the desktop app only: a
// server's list is its owner's to widen, and is explained where it is refused.

import { useQueryClient } from '@tanstack/react-query';
import { FolderLock } from 'lucide-react';
import { useState } from 'react';
import { PanelButton } from '@/components/ui/panel-button';
import { usePaneStore } from '@/lib/panes/pane-store';
import { personOnly } from '@/lib/person-only';
import { fsRootsAdd } from '@/lib/tauri-cmd';
import { isTauri } from '@/lib/transport';

/** Rust's words for it (`path_allow.rs`). */
export const isFolderRefusal = (message: string): boolean =>
	isTauri() && message.includes('path outside allowlist');

/** A whole drive or disk: too much to allow with one click. */
const isWholeDisk = (folder: string): boolean => /^(?:[A-Za-z]:)?[\\/]*$/.test(folder);

/** The question each viewer asks about its file (`viewer/lib/folder-refused.ts`). */
export const FOLDER_REFUSED_KEY = 'folder-refused';

export function FolderRefused({ folder }: { folder: string }) {
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	const allow = async () => {
		setBusy(true);
		setProblem(null);
		try {
			await fsRootsAdd(folder);
			// Everything that was refused looks again, here and in other panes.
			await Promise.all([
				qc.invalidateQueries({ queryKey: [FOLDER_REFUSED_KEY] }),
				qc.invalidateQueries({ queryKey: ['fs'] }),
			]);
		} catch (e) {
			setProblem(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div role="alert" className="flex items-start gap-2 p-3 text-[13px] text-foreground">
			<FolderLock aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
			<div className="flex min-w-0 flex-col gap-2">
				<p>Ikenga isn’t allowed to open this folder yet.</p>
				<p className="font-mono text-xs [overflow-wrap:anywhere]">{folder}</p>
				<p className="text-xs text-muted-foreground">
					Allow it, and Ikenga and the agents in it can open everything inside.
				</p>
				<div className="flex flex-wrap gap-2">
					{!isWholeDisk(folder) && (
						// An agent can't widen what it may open.
						<PanelButton
							kind="primary"
							{...personOnly}
							disabled={busy}
							onClick={() => void allow()}
						>
							{busy ? 'Allowing…' : 'Allow this folder'}
						</PanelButton>
					)}
					<PanelButton
						kind="outline"
						onClick={() => usePaneStore.getState().navigateFocused('/settings/storage')}
					>
						Folders you can open
					</PanelButton>
				</div>
				{problem && (
					<p className="text-xs text-[var(--danger-text)] [overflow-wrap:anywhere]">
						Couldn’t allow it: {problem}
					</p>
				)}
			</div>
		</div>
	);
}
