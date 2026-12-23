// /ngwa/item/$itemId — one thing's page. `?tab=` names a section.

import { createFileRoute, useNavigate, useParams } from '@tanstack/react-router';
import { z } from 'zod';
import { useEquipment } from '@/lib/ngwa/use-equipment';
import { useNgwaItemActions } from '@/lib/ngwa/use-ngwa-actions';
import { useShellStore } from '@/lib/shell/shell-store';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { NgwaItemDetailSurface } from '@/shell/ngwa/ngwa-item-detail-surface';
import { NgwaPage, Note, Waiting } from '@/shell/ngwa/ngwa-page';
import { findRow } from '@/shell/ngwa/ngwa-sidebar';
import { useProblemActions } from '@/shell/ngwa/use-problem-actions';
import '@/shell/ngwa/ngwa.css';

function NgwaItemDetailPage() {
	const { itemId } = useParams({ from: '/ngwa/item/$itemId' });
	const { tab } = Route.useSearch();
	const navigate = useNavigate();
	const eq = useEquipment();
	const { items, storeCatalog, unreadableSources, isLoading, error } = eq;
	const projects = useShellStore((s) => s.projects);
	const row = findRow(eq.rows, itemId);
	const item = row?.copies.find((c) => c.id === itemId) ?? row?.item ?? null;
	const { actionsFor, copyChoices, dialog, status } = useNgwaItemActions({
		items,
		storeCatalog,
		unreadableSources,
		settingsItem: item,
	});
	const fix = useProblemActions();
	const back = () => void navigate({ to: '/ngwa/installed' });

	if (!item) {
		return (
			<NgwaPage title={isLoading ? 'Reading…' : 'It isn’t installed'}>
				{isLoading ? (
					<Waiting>Looking for what is installed. The first time can take 2 minutes.</Waiting>
				) : (
					<div className="px-6">
						<Note
							tone={error ? 'danger' : 'plain'}
							title={error ? 'Couldn’t read what is installed' : `Nothing here is called ${itemId}`}
							actions={
								<>
									{error && (
										<PanelButton kind="outline" onClick={eq.refetch}>
											Try again
										</PanelButton>
									)}
									<PanelButton kind="outline" onClick={back}>
										See what is installed
									</PanelButton>
									{!error && (
										<PanelButton
											kind="quiet"
											onClick={() =>
												void navigate({ to: '/ngwa/store', search: { search: itemId } })
											}
										>
											Look in the Store
										</PanelButton>
									)}
								</>
							}
						>
							{error ? String(error.message ?? error) : 'It may have been removed or renamed.'}
						</Note>
					</div>
				)}
			</NgwaPage>
		);
	}

	const conflict = row?.pair ?? null;
	return (
		<>
			<NgwaItemDetailSurface
				item={item}
				row={row}
				items={items}
				tab={tab}
				onTab={(id) =>
					void navigate({
						to: '/ngwa/item/$itemId',
						params: { itemId },
						search: { tab: id === 'overview' ? undefined : id },
					})
				}
				onBack={back}
				actions={actionsFor(item)}
				personal={conflict ? actionsFor(conflict.personal) : null}
				copyChoices={conflict ? copyChoices(conflict) : null}
				fix={fix}
				projectName={(id) => projects.find((p) => p.id === id)?.display_name || id}
				status={status}
			/>
			{dialog}
			{fix.dialogs}
		</>
	);
}

export const Route = createFileRoute('/ngwa/item/$itemId')({
	component: NgwaItemDetailPage,
	validateSearch: z.object({ tab: z.string().optional().catch(undefined) }),
});
