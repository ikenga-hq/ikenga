// /ngwa/health — System check. The address keeps its old name so links hold;
// `?section=` opens and moves to one part. What was `section=data` (size,
// backups, leftover rows) is in Settings now, and links to it go there.

import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { useNgwaSnapshot } from '@/lib/ngwa/use-ngwa-snapshot';
import { NgwaHealthSurface } from '@/shell/ngwa/ngwa-health-surface';
import { useProblemActions } from '@/shell/ngwa/use-problem-actions';
import '@/shell/ngwa/ngwa.css';

const healthSearchSchema = z.object({
	section: z
		.enum(['connection', 'violations', 'sidecars', 'cron', 'data', 'trust', 'engines'])
		.optional()
		.catch(undefined),
});

function NgwaHealthPage() {
	const { section } = Route.useSearch();
	const navigate = useNavigate();
	const { items, snapshot, unreadableSources, isLoading, error, refetch } = useNgwaSnapshot();
	const fix = useProblemActions();

	return (
		<>
			<NgwaHealthSurface
				items={items}
				snapshot={snapshot}
				isLoading={isLoading}
				error={error}
				unreadableSources={unreadableSources}
				section={section === 'data' ? undefined : section}
				fix={fix}
				onOpenItem={(itemId, tab) =>
					void navigate({ to: '/ngwa/item/$itemId', params: { itemId }, search: { tab } })
				}
				onOpenStorage={() => void navigate({ to: '/settings/storage' })}
				onOpenServer={() => void navigate({ to: '/settings/about', search: { show: 'server-health' } })}
				onOpenStore={() => void navigate({ to: '/ngwa/store', search: { kind: 'engines' } })}
				onRecheck={refetch}
			/>
			{fix.dialogs}
		</>
	);
}

export const Route = createFileRoute('/ngwa/health')({
	component: NgwaHealthPage,
	validateSearch: healthSearchSchema,
	beforeLoad: ({ search }) => {
		if (search.section === 'data') 
			throw redirect({ to: '/settings/storage', search: { show: 'data-health' } });
	},
});
