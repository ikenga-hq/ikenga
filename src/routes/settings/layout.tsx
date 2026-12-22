// Settings › Layout: what sits in the rail and the Project sidebar, and where
// things open.

import { createFileRoute } from '@tanstack/react-router';
import { ArrowDown, ArrowUp } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useShellStore } from '@/lib/shell/shell-store';
import { builtInSections } from '@/shell/explorer/section-registry';
import { SettingsBody, SettingsCard, SettingsRow } from '@/shell/settings/section';
import { ActivityBarSectionBody } from './-components/activity-bar-body';
import { ArtifactGridSectionBody } from './-components/artifact-grid-body';
import { ResetLayoutButton } from './-components/reset-layout';

function LayoutPage() {
	return (
		<SettingsBody>
			<SettingsCard title="Pinned in the rail" anchor="pins" flush>
				<ActivityBarSectionBody />
			</SettingsCard>
			<SidebarSections />
			<SettingsCard title="Where things open">
				<ArtifactGridSectionBody />
			</SettingsCard>
			<SettingsCard title="Start over">
				<SettingsRow
					anchor="reset-layout"
					label="Put the layout back"
					desc="Panes, their sizes and open tabs go back to how Ikenga started."
				>
					<ResetLayoutButton />
				</SettingsRow>
			</SettingsCard>
		</SettingsBody>
	);
}

/** Show, hide and reorder the Project sidebar's sections: the same stored
 *  state as the sidebar's own Sections menu. */
export function SidebarSections() {
	const stored = useShellStore((s) => s.explorerSections);
	const setHidden = useShellStore((s) => s.setExplorerSectionHidden);
	const move = useShellStore((s) => s.moveExplorerSection);
	const sections = [...stored]
		.sort((a, b) => a.order - b.order)
		.map((s) => ({ ...s, def: builtInSections.find((d) => d.id === s.id) }));
	const shown = sections.filter((s) => !s.hidden);

	return (
		<SettingsCard
			title="In the Project sidebar"
			anchor="workspace.explorerSections"
			aside={`${shown.length} of ${sections.length} shown`}
			desc="Hiding a section keeps what’s in it."
		>
			{sections.map((s) => {
				const name = s.def?.title ?? s.id;
				const Icon = s.def?.icon;
				const place = shown.findIndex((v) => v.id === s.id);
				return (
					<SettingsRow
						key={s.id}
						label={
							<span className="flex items-center gap-2.5" data-sidebar-section={s.id}>
								{Icon && (
									<Icon aria-hidden className="h-4 w-4 text-muted-foreground" strokeWidth={1.75} />
								)}
								{name}
							</span>
						}
					>
						<div className="flex items-center gap-1">
							{/* A hidden section keeps its place; moving steps over it. */}
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={`Move ${name} up`}
								disabled={s.hidden || place <= 0}
								onClick={() => move(s.id, -1)}
							>
								<ArrowUp />
							</Button>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={`Move ${name} down`}
								disabled={s.hidden || place === shown.length - 1}
								onClick={() => move(s.id, 1)}
							>
								<ArrowDown />
							</Button>
							<Switch
								aria-label={`Show ${name}`}
								className="ml-2"
								checked={!s.hidden}
								onCheckedChange={(on) => setHidden(s.id, !on)}
							/>
						</div>
					</SettingsRow>
				);
			})}
		</SettingsCard>
	);
}

export const Route = createFileRoute('/settings/layout')({
	component: LayoutPage,
});
