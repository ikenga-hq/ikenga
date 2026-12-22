// Compare density — two artifacts side by side.
//
// Layout: header chrome / [left renderer | right renderer | right rail] /
//   footer with swap + close-left + close-right + per-side promote.
//
// Right rail is Terminal-only at compare density (per the unified plan;
// Code / DOM / Manifest need a single focused artifact — open either
// side in loupe to use them).

import { ArrowLeftRight, GitCompare, X } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { cn } from '@/components/ui/utils';
import { usePaneStore } from '@/lib/panes/pane-store';
import { mainOf, swapWithMain } from '@/shell/artifact-studio/density/make-main';
import { pickRenderer } from '@/shell/artifact-studio/renderers';
import { RightRail, useRightRailTab } from '@/shell/artifact-studio/right-rail';

interface StudioCompareProps {
	paneId: string;
	a: string;
	b: string;
}

function basename(path: string): string {
	const slash = path.lastIndexOf('/');
	return slash >= 0 ? path.slice(slash + 1) : path;
}

export function StudioCompare({ paneId, a, b }: StudioCompareProps) {
	const replaceView = usePaneStore((s) => s.replaceActiveViewAndPushHistory);
	const [rightTab, setRightTab] = useRightRailTab('terminal');
	// Local swap — flipping the slots is purely presentational; the
	// canonical / variant promotion has its own button that renames on
	// disk. `swapped: true` renders `b` on the left and `a` on the right.
	const [swapped, setSwapped] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const [left, right] = swapped ? [b, a] : [a, b];

	const LeftRenderer = useMemo(() => pickRenderer(left).Component, [left]);
	const RightRenderer = useMemo(() => pickRenderer(right).Component, [right]);

	const onSwap = useCallback(() => setSwapped((v) => !v), []);

	const onCloseLeft = useCallback(() => {
		replaceView(paneId, { kind: 'artifact-studio', path: right, density: 'loupe' });
	}, [paneId, right, replaceView]);
	const onCloseRight = useCallback(() => {
		replaceView(paneId, { kind: 'artifact-studio', path: left, density: 'loupe' });
	}, [paneId, left, replaceView]);

	// Which side is the main version. Null when neither is, and then there is
	// nothing to promote to.
	const main = useMemo(() => mainOf(a, b), [a, b]);

	const onMakeMain = useCallback(
		async (versionPath: string, mainPath: string) => {
			setBusy(true);
			setError(null);
			try {
				await swapWithMain(versionPath, mainPath);
				// The file at `mainPath` is now the promoted version. Compare it
				// with the former main version, so the user can review the swap.
				replaceView(paneId, {
					kind: 'artifact-studio',
					path: mainPath,
					density: 'compare',
					vs: versionPath,
				});
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
			} finally {
				setBusy(false);
			}
		},
		[paneId, replaceView]
	);

	const promoteFor = (path: string): PanePromote => {
		if (!main) return { kind: 'no-main' };
		if (path === main) return { kind: 'is-main' };
		return { kind: 'version', busy, onPromote: () => void onMakeMain(path, main) };
	};

	return (
		<div className="flex h-full w-full flex-col bg-background" data-pane-id={paneId}>
			<div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5 text-xs">
				<GitCompare className="h-3.5 w-3.5 text-muted-foreground" />
				<span className="font-mono">{basename(left)}</span>
				<span className="text-muted-foreground">↔</span>
				<span className="font-mono">{basename(right)}</span>
				<span className="ml-auto flex items-center gap-1">
					<HeaderButton onClick={onSwap} title="Swap sides" aria-label="Swap left and right">
						<ArrowLeftRight className="h-3.5 w-3.5" />
					</HeaderButton>
				</span>
			</div>
			<div className="flex-1 min-h-0 overflow-hidden">
				<PanelGroup direction="horizontal" autoSaveId={`studio-compare:${a}|${b}`}>
					<Panel defaultSize={70} minSize={30}>
						<PanelGroup direction="horizontal" autoSaveId={`studio-compare-split:${a}|${b}`}>
							<Panel defaultSize={50} minSize={20}>
								<ComparePane
									path={left}
									Renderer={LeftRenderer}
									paneId={paneId}
									sideLabel="left"
									onClose={onCloseLeft}
									promote={promoteFor(left)}
								/>
							</Panel>
							<PanelResizeHandle className="w-px bg-border hover:bg-accent" />
							<Panel defaultSize={50} minSize={20}>
								<ComparePane
									path={right}
									Renderer={RightRenderer}
									paneId={paneId}
									sideLabel="right"
									onClose={onCloseRight}
									promote={promoteFor(right)}
								/>
							</Panel>
						</PanelGroup>
					</Panel>
					<PanelResizeHandle className="w-px bg-border hover:bg-accent" />
					<Panel defaultSize={30} minSize={20}>
						<RightRail
							tab={rightTab}
							onChangeTab={setRightTab}
							slots={{
								terminal: (
									<div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
										Attach a terminal in loupe view to use it here.
									</div>
								),
							}}
						/>
					</Panel>
				</PanelGroup>
			</div>
			{error && (
				<div className="shrink-0 border-t border-destructive/40 bg-destructive/10 px-3 py-1.5 font-mono text-[10px] text-destructive">
					Could not swap the names: {error}
				</div>
			)}
		</div>
	);
}

type PanePromote =
	| { kind: 'is-main' }
	| { kind: 'no-main' }
	| { kind: 'version'; busy: boolean; onPromote: () => void };

interface ComparePaneProps {
	path: string;
	Renderer: React.ComponentType<{
		path: string;
		paneId: string;
		density: 'grid' | 'loupe' | 'compare';
		source?: 'pane';
	}>;
	paneId: string;
	sideLabel: 'left' | 'right';
	onClose: () => void;
	promote: PanePromote;
}

function ComparePane({ path, Renderer, paneId, sideLabel, onClose, promote }: ComparePaneProps) {
	return (
		<div className="flex h-full w-full flex-col">
			<div className="flex shrink-0 items-center gap-1.5 border-b border-border bg-muted/10 px-2 py-1 text-xs">
				<span className="font-mono text-foreground/80">{basename(path)}</span>
				<span className="ml-auto flex items-center gap-1">
					{promote.kind === 'is-main' ? (
						<span className="px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
							◉ main version
						</span>
					) : (
						<button
							type="button"
							onClick={promote.kind === 'version' ? promote.onPromote : undefined}
							disabled={promote.kind === 'no-main' || promote.busy}
							title={
								promote.kind === 'no-main'
									? 'Compare this with the main version of the same file to swap them'
									: 'Make this the main version (the two files swap names on disk)'
							}
							className={cn(
								'rounded border border-border px-1.5 py-0.5 font-mono text-[10px] transition-colors',
								'text-muted-foreground hover:border-foreground/40 hover:text-foreground',
								'disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-border disabled:hover:text-muted-foreground'
							)}
						>
							◉ make main
						</button>
					)}
					<HeaderButton
						onClick={onClose}
						title={`Close ${sideLabel} side (drop to loupe on the other)`}
						aria-label={`Close ${sideLabel} side`}
					>
						<X className="h-3.5 w-3.5" />
					</HeaderButton>
				</span>
			</div>
			<div className="flex-1 min-h-0">
				<Renderer path={path} paneId={paneId} density="compare" source="pane" />
			</div>
		</div>
	);
}

interface HeaderButtonProps {
	onClick: () => void;
	title?: string;
	'aria-label': string;
	children: React.ReactNode;
}

function HeaderButton({ onClick, title, children, ...rest }: HeaderButtonProps) {
	return (
		<button
			type="button"
			onClick={onClick}
			title={title}
			aria-label={rest['aria-label']}
			className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
		>
			{children}
		</button>
	);
}
