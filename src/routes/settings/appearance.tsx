import { createFileRoute } from '@tanstack/react-router';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useCallback, useRef } from 'react';

import { cn } from '@/components/ui/utils';
import {
	type IkengaDensity,
	type IkengaMode,
	type IkengaTheme,
	type IkengaTintStrength,
	useIkengaStore,
} from '@/lib/ikenga/theme-store';
import { writeSettingsField } from '@/lib/settings/client';
import type { SettingsWriteOptions } from '@/lib/settings/types';
import { SettingsBody, SettingsCard } from '@/shell/settings/section';
import { SettingsFieldRow, useSettingsSection } from '@/shell/settings/field';

interface AppearanceProjectValueMap {
	'appearance.theme': IkengaTheme;
	'appearance.mode': IkengaMode;
	'appearance.density': IkengaDensity;
	'appearance.tintStrength': IkengaTintStrength;
}

// Per-theme preview palettes — driven by the theme value, not the host theme,
// so each card always renders in its own colors.
interface ThemePreviewPalette {
	bg: string;
	surface: string;
	text: string;
	accent: string;
	dot: string;
}

const THEMES: Array<{
	value: IkengaTheme;
	label: string;
	preview: ThemePreviewPalette;
}> = [
	{
		value: 'A',
		label: 'Dusk Wood',
		preview: {
			bg: 'hsl(28, 18%, 4%)',
			surface: 'hsl(28, 14%, 14%)',
			text: 'hsl(36, 28%, 90%)',
			accent: 'hsl(20, 50%, 34%)',
			dot: 'hsl(20, 50%, 34%)',
		},
	},
	{
		value: 'B',
		label: 'Kola Daylight',
		preview: {
			bg: 'hsl(36, 12%, 8%)',
			surface: 'hsl(36, 10%, 18%)',
			text: 'hsl(40, 28%, 92%)',
			accent: 'hsl(42, 84%, 60%)',
			dot: 'hsl(42, 84%, 60%)',
		},
	},
	{
		value: 'C',
		label: 'Bronze Shrine',
		preview: {
			bg: 'hsl(180, 14%, 7%)',
			surface: 'hsl(180, 12%, 16%)',
			text: 'hsl(40, 18%, 90%)',
			accent: 'hsl(170, 35%, 50%)',
			dot: 'hsl(170, 35%, 50%)',
		},
	},
];

const DENSITIES: Array<{ value: IkengaDensity; label: string; gap: string }> = [
	{ value: 'compact', label: 'Compact', gap: '1px' },
	{ value: 'comfortable', label: 'Comfortable', gap: '3px' },
	{ value: 'spacious', label: 'Spacious', gap: '5px' },
];

const TINTS: Array<{ value: IkengaTintStrength; label: string }> = [
	{ value: 'off', label: 'Off' },
	{ value: 'subtle', label: 'Subtle' },
	{ value: 'strong', label: 'Strong' },
];

function AppearancePage() {
	const { scope, projectId, result, refresh } = useSettingsSection();
	const theme = useIkengaStore((s) => s.theme);
	const mode = useIkengaStore((s) => s.mode);
	const density = useIkengaStore((s) => s.density);
	const tintStrength = useIkengaStore((s) => s.tintStrength);
	const setTheme = useIkengaStore((s) => s.setTheme);
	const setMode = useIkengaStore((s) => s.setMode);
	const setDensity = useIkengaStore((s) => s.setDensity);
	const setTintStrength = useIkengaStore((s) => s.setTintStrength);

	const isProject = scope === 'project';
	const appearance = result?.effective.appearance ?? {};

	async function writeProject<K extends keyof AppearanceProjectValueMap>(
		field: K,
		value: AppearanceProjectValueMap[K]
	) {
		if (!projectId) return;
		await writeSettingsField({ scope: 'project', field, value, projectId } as SettingsWriteOptions);
		refresh();
	}

	return (
		<SettingsBody>
			<SettingsCard title="Look">
				<div className="divide-y divide-border">
					<SettingsFieldRow
						field="appearance.theme"
						label="Look"
						desc="Each has a dark and a light side."
						stacked
					>
						<div className="grid grid-cols-1 gap-3 @min-[40rem]/settings:grid-cols-3">
							{THEMES.map((opt) => (
								<ThemeCard
									key={opt.value}
									label={opt.label}
									palette={opt.preview}
									active={(isProject ? (appearance.theme ?? theme) : theme) === opt.value}
									onSelect={() => {
										if (isProject) void writeProject('appearance.theme', opt.value);
										else setTheme(opt.value);
									}}
								/>
							))}
						</div>
					</SettingsFieldRow>

					<SettingsFieldRow
						field="appearance.mode"
						label="Dark or light"
						desc="Match this computer follows its day and night setting."
					>
						<SegmentedControl<IkengaMode>
							value={isProject ? ((appearance.mode as IkengaMode | undefined) ?? mode) : mode}
							onChange={(next) => {
								if (isProject) void writeProject('appearance.mode', next);
								else setMode(next);
							}}
							ariaLabel="Dark or light"
							items={[
								{ value: 'light', label: 'Light', Icon: Sun },
								{ value: 'dark', label: 'Dark', Icon: Moon },
								{
									value: 'system',
									label: 'Match this computer',
									Icon: Monitor,
								},
							]}
						/>
					</SettingsFieldRow>

					<SettingsFieldRow
						field="appearance.density"
						label="Space between rows"
						desc="Spacious gives buttons room for a finger."
					>
						<SegmentedControl<IkengaDensity>
							value={
								isProject ? ((appearance.density as IkengaDensity | undefined) ?? density) : density
							}
							onChange={(next) => {
								if (isProject) void writeProject('appearance.density', next);
								else setDensity(next);
							}}
							ariaLabel="Space between rows"
							items={DENSITIES.map((d) => ({
								value: d.value,
								label: d.label,
								glyph: <DensityGlyph gap={d.gap} />,
							}))}
						/>
					</SettingsFieldRow>
				</div>
			</SettingsCard>

			<SettingsCard title="Icons">
				<div className="divide-y divide-border">
					<SettingsFieldRow
						field="appearance.tintStrength"
						label="Colour behind icons"
						desc="Tells the parts of Ikenga apart."
					>
						<SegmentedControl<IkengaTintStrength>
							value={
								isProject
									? ((appearance.tintStrength as IkengaTintStrength | undefined) ?? tintStrength)
									: tintStrength
							}
							onChange={(next) => {
								if (isProject) void writeProject('appearance.tintStrength', next);
								else setTintStrength(next);
							}}
							ariaLabel="Colour behind icons"
							items={TINTS.map((t) => ({ value: t.value, label: t.label }))}
						/>
					</SettingsFieldRow>
				</div>
			</SettingsCard>
		</SettingsBody>
	);
}

interface SegmentedItem<T extends string> {
	value: T;
	label: string;
	Icon?: React.ComponentType<{ className?: string }>;
	glyph?: React.ReactNode;
	disabled?: boolean;
	title?: string;
}

function SegmentedControl<T extends string>({
	value,
	onChange,
	items,
	ariaLabel,
}: {
	value: T;
	onChange: (v: T) => void;
	items: SegmentedItem<T>[];
	ariaLabel?: string;
}) {
	const groupRef = useRef<HTMLDivElement | null>(null);

	const enabled = items.filter((i) => !i.disabled);

	const focusItem = useCallback((val: string) => {
		requestAnimationFrame(() => {
			groupRef.current?.querySelector<HTMLElement>(`[data-seg-val="${val}"]`)?.focus();
		});
	}, []);

	const onKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLDivElement>) => {
			if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
			if (enabled.length === 0) return;
			const pos = enabled.findIndex((i) => i.value === value);
			let next = pos;
			if (e.key === 'ArrowRight') next = pos < 0 ? 0 : Math.min(pos + 1, enabled.length - 1);
			else if (e.key === 'ArrowLeft') next = pos < 0 ? 0 : Math.max(pos - 1, 0);
			else if (e.key === 'Home') next = 0;
			else if (e.key === 'End') next = enabled.length - 1;
			const target = enabled[next];
			if (!target || target.value === value) {
				e.preventDefault();
				return;
			}
			e.preventDefault();
			onChange(target.value);
			focusItem(target.value);
		},
		[enabled, value, onChange, focusItem]
	);

	return (
		<div
			ref={groupRef}
			role="group"
			aria-label={ariaLabel}
			onKeyDown={onKeyDown}
			className="inline-flex items-center gap-0.5 rounded-md border border-border p-0.5"
			style={{ background: 'var(--bg-base)' }}
		>
			{items.map((item) => {
				const Icon = item.Icon;
				const active = value === item.value;
				return (
					<button
						key={item.value}
						type="button"
						disabled={item.disabled}
						title={item.title}
						aria-pressed={active}
						data-seg-val={item.value}
						onClick={() => !item.disabled && onChange(item.value)}
						className={cn(
							'inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[13px] transition-colors',
							'outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring',
							active
								? 'bg-card text-foreground shadow-sm'
								: 'text-muted-foreground hover:text-foreground',
							item.disabled && 'cursor-not-allowed opacity-50'
						)}
					>
						{Icon && <Icon className="h-3.5 w-3.5" />}
						{item.glyph}
						<span>{item.label}</span>
					</button>
				);
			})}
		</div>
	);
}

function DensityGlyph({ gap }: { gap: string }) {
	return (
		<span aria-hidden="true" className="inline-flex flex-col" style={{ gap, width: '12px' }}>
			<span className="block h-[1.5px] w-full rounded bg-current" />
			<span className="block h-[1.5px] w-full rounded bg-current" />
			<span className="block h-[1.5px] w-full rounded bg-current" />
		</span>
	);
}

function ThemeCard({
	label,
	palette,
	active,
	onSelect,
}: {
	label: string;
	palette: ThemePreviewPalette;
	active: boolean;
	onSelect: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onSelect}
			aria-pressed={active}
			className={cn(
				'group flex cursor-pointer flex-col overflow-hidden rounded-md border bg-card text-left transition-colors',
				'outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring',
				active
					? 'border-primary shadow-[inset_0_0_0_1px_var(--primary)]'
					: 'border-border-soft hover:border-foreground/20'
			)}
		>
			<div
				aria-hidden="true"
				className="grid h-16 grid-rows-[auto_1fr_auto] gap-[5px] border-b border-border-soft p-2"
				style={{ background: palette.bg }}
			>
				<div className="flex items-center gap-1">
					<span
						className="h-[5px] w-[5px] shrink-0 rounded-full"
						style={{ background: palette.dot }}
					/>
					<span className="h-1 w-7 shrink-0 rounded-[2px]" style={{ background: palette.text }} />
				</div>
				<div className="flex items-center gap-1">
					<span
						className="h-1 w-[52px] shrink-0 rounded-[2px]"
						style={{ background: palette.surface }}
					/>
					<span className="h-1 flex-1 rounded-[2px]" style={{ background: palette.surface }} />
				</div>
				<div className="flex items-center gap-1">
					<span
						className="h-1 w-[18px] shrink-0 rounded-[2px]"
						style={{ background: palette.accent }}
					/>
					<span className="h-1 flex-1 rounded-[2px]" style={{ background: palette.surface }} />
				</div>
			</div>
			<div
				className="flex items-center justify-between gap-2 px-2.5 py-1.5"
				style={{
					background: 'var(--bg-sunken)',
					fontSize: '12px',
				}}
			>
				<span className="font-medium text-foreground">{label}</span>
				<span
					className={cn(
						'h-3 w-3 rounded-full border',
						active ? 'border-primary bg-primary' : 'border-border'
					)}
				/>
			</div>
		</button>
	);
}

export const Route = createFileRoute('/settings/appearance')({
	component: AppearancePage,
});
