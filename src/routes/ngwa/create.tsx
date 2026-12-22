// /ngwa/create — make a new one. `?kind=` and `?scope=` fill in the form.

import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { useNgwaSnapshot } from '@/lib/ngwa/use-ngwa-snapshot';
import { NgwaCreateSurface } from '@/shell/ngwa/ngwa-create-surface';
import '@/shell/ngwa/ngwa.css';

function NgwaCreatePage() {
	const { kind, scope } = Route.useSearch();
	const navigate = useNavigate();
	const { items, refetch } = useNgwaSnapshot();
	return (
		<NgwaCreateSurface
			initialKind={kind}
			initialScope={scope}
			taken={items}
			onCreated={refetch}
			onOpenItem={(itemId) => void navigate({ to: '/ngwa/item/$itemId', params: { itemId } })}
		/>
	);
}

export const Route = createFileRoute('/ngwa/create')({
	component: NgwaCreatePage,
	validateSearch: z.object({
		kind: z.string().optional().catch(undefined),
		scope: z.string().optional().catch(undefined),
	}),
});
