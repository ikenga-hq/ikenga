import { FileCode, GitBranch } from 'lucide-react';
import { useEffect, useState } from 'react';
import { iykeFetch } from '@/lib/iyke/client';
import { listen } from '@/lib/transport';
import type { HookEventPayload } from './tool-call-feed';

/** Tools that change a file. `Read`, `Grep` and `Glob` carry a path as well, so
 *  the path alone does not mean the file was touched. Same set as
 *  `artifact_watcher.rs::artifact_target`. */
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** The file a hook event says was changed, or null when it changed none. */
export function editedPath(p: HookEventPayload | null | undefined): string | null {
	if (p?.hook_event_name !== 'PostToolUse' || !EDIT_TOOLS.has(p.tool_name ?? '')) return null;
	const input = p.tool_input;
	const path = input?.file_path ?? input?.notebook_path ?? input?.path;
	return typeof path === 'string' && path ? path : null;
}

/** The files the agent in this terminal changed. A read-only list: it does not
 *  look at Git, so it offers no stage, revert or commit. */
export function GitLedger({ sessionId }: { sessionId: string }) {
	const [files, setFiles] = useState<string[]>([]);

	useEffect(() => {
		let cancelled = false;
		let unlisten: (() => void) | undefined;
		setFiles([]);

		const record = (events: HookEventPayload[]) => {
			const paths = events
				.filter((p) => p?.ikenga_terminal_id === sessionId)
				.map(editedPath)
				.filter((p): p is string => p !== null);
			if (cancelled || paths.length === 0) return;
			setFiles((prev) => [...new Set([...prev, ...paths])]);
		};

		// Edits made before this panel opened.
		iykeFetch('/iyke/hooks/events')
			.then((res) => (res.ok ? res.json() : []))
			.then((events: unknown) => {
				if (Array.isArray(events)) record(events as HookEventPayload[]);
			})
			.catch(() => {});

		listen<HookEventPayload>('hooks://event', (event) => record([event.payload]))
			.then((fn) => {
				if (cancelled) fn();
				else unlisten = fn;
			})
			.catch(() => {});

		return () => {
			cancelled = true;
			unlisten?.();
		};
	}, [sessionId]);

	if (files.length === 0) {
		return (
			<div className="flex h-full flex-col items-center justify-center p-6 text-center text-xs text-muted-foreground font-mono select-none">
				<GitBranch className="mb-2 h-6 w-6 text-muted-foreground/40" />
				<p className="font-semibold text-zinc-300">Files changed</p>
				<p className="mt-1 text-[11px]">
					Files the agent edits in this terminal are listed here. None so far.
				</p>
			</div>
		);
	}

	return (
		<div className="flex h-full flex-col bg-zinc-950 p-3 text-xs font-mono text-zinc-200">
			<div className="flex items-center gap-1.5 border-b border-border/40 pb-2.5 font-semibold text-sky-400">
				<GitBranch className="h-3.5 w-3.5" />
				<span>Files changed ({files.length})</span>
			</div>

			<ul className="mt-2 flex-1 space-y-1 overflow-y-auto">
				{files.map((path) => (
					<li
						key={path}
						title={path}
						className="flex items-center gap-2 rounded border border-zinc-800/40 bg-zinc-900/40 p-2"
					>
						<FileCode className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
						<span className="truncate text-[11px]">{path}</span>
					</li>
				))}
			</ul>
		</div>
	);
}
