import { ChevronDown, Columns2, MoreHorizontal } from 'lucide-react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';

export type Mode = 'look' | 'comment' | 'text';
const MODES: readonly { id: Mode; label: string; hint: string }[] = [
	{ id: 'look', label: 'Look', hint: '' },
	{ id: 'comment', label: 'Comment', hint: 'Click anything on the page to comment on it' },
	{ id: 'text', label: 'Edit text', hint: 'Click any text on the page to change it' },
];

export const SCREENS = {
	desktop: { label: 'Desktop', width: null },
	tablet: { label: 'Tablet', width: 820 },
	phone: { label: 'Phone', width: 390 },
} as const;
export type Screen = keyof typeof SCREENS;

export interface MoreItem {
	label: string;
	run: () => void;
	/** Why it can't be done here. */
	not?: string | null;
}

export function StudioBar({
	mode,
	onMode,
	mayNot,
	screen,
	onScreen,
	unsaved,
	saving,
	onSave,
	onCompare,
	more,
	panel,
}: {
	mode: Mode;
	onMode: (m: Mode) => void;
	/** Why a mode is off here. */
	mayNot: Partial<Record<Mode, string | null>>;
	screen: Screen;
	onScreen: (s: Screen) => void;
	unsaved: boolean;
	saving: boolean;
	onSave: () => void;
	/** `null` when there is no other version. */
	onCompare: (() => void) | null;
	more: readonly (MoreItem | null)[];
	/** In a narrow pane the tabs take the page's place; this switches. */
	panel: { open: boolean; toggle: () => void } | null;
}) {
	const hint = MODES.find((m) => m.id === mode)?.hint;
	return (
		<div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
			<fieldset className="flex gap-0.5 rounded-[var(--radius-md)] border border-[var(--edge)] p-0.5">
				<legend className="sr-only">What a click on the page does</legend>
				{MODES.map((m) => {
					const not = mayNot[m.id] ?? null;
					return (
						<button
							key={m.id}
							type="button"
							aria-pressed={mode === m.id}
							aria-disabled={not !== null}
							title={not ?? undefined}
							onClick={() => !not && onMode(m.id)}
							className={cn(
								'h-7 rounded-[var(--radius-sm)] border px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
								mode === m.id
									? 'border-[var(--edge)] bg-[var(--bg-raised)] font-medium text-foreground'
									: 'border-transparent text-muted-foreground hover:text-foreground'
							)}
						>
							{m.label}
						</button>
					);
				})}
			</fieldset>
			<span
				role="status"
				className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground"
				title={hint}
			>
				{hint}
			</span>
			{unsaved && (
				<>
					<span role="status" aria-label="Unsaved changes" className="text-[13px] text-foreground">
						Not saved
					</span>
					<PanelButton kind="primary" disabled={saving} onClick={onSave}>
						{saving ? 'Saving…' : 'Save'}
					</PanelButton>
				</>
			)}
			{panel && (
				<PanelButton kind="outline" aria-pressed={panel.open} onClick={panel.toggle}>
					{panel.open ? 'Show the page' : 'Comments and more'}
				</PanelButton>
			)}
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<PanelButton kind="outline" aria-label={`Screen size: ${SCREENS[screen].label}`}>
						{SCREENS[screen].label}
						<ChevronDown aria-hidden className="ml-1.5 h-4 w-4" />
					</PanelButton>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="text-[13px]">
					<DropdownMenuRadioGroup value={screen} onValueChange={(v) => onScreen(v as Screen)}>
						{Object.entries(SCREENS).map(([id, s]) => (
							<DropdownMenuRadioItem key={id} value={id}>
								{s.label}
								{s.width && (
									<span className="ml-3 text-xs text-muted-foreground">{s.width} wide</span>
								)}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			<PanelButton
				kind="outline"
				aria-disabled={onCompare === null}
				title={onCompare ? undefined : 'There is only one version'}
				onClick={() => onCompare?.()}
			>
				<Columns2 aria-hidden className="mr-1.5 h-4 w-4" />
				Compare
			</PanelButton>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<PanelButton kind="quiet" aria-label="More">
						<MoreHorizontal aria-hidden className="h-4 w-4" />
					</PanelButton>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="text-[13px]">
					{more.map((item, i) =>
						item ? (
							<DropdownMenuItem
								key={item.label}
								disabled={Boolean(item.not)}
								title={item.not ?? undefined}
								onSelect={item.run}
							>
								{item.label}
							</DropdownMenuItem>
						) : (
							// biome-ignore lint/suspicious/noArrayIndexKey: separators have no identity
							<DropdownMenuSeparator key={i} />
						)
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}
