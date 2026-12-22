// /settings/actions/$tab: Keys, menus and actions. Three views in the tab bar
// (keys, menus, actions), plus `editor` and `import`, which open from them.
// An unknown `$tab` goes to `actions`.

import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { ActionsShell } from '@/shell/actions/shell';
import { isActionsTab, type ActionsTabId } from '@/shell/actions/types';

const actionsTabSearchSchema = z.object({
	/** An action id to focus once the Editor tab (WP-58) reads it — plumbed
	 *  here so the Actions tab's detail pane can link into it today. */
	action: z.string().optional(),
});

export const Route = createFileRoute('/settings/actions/$tab')({
	beforeLoad: ({ params }) => {
		if (!isActionsTab(params.tab)) {
			throw redirect({ to: '/settings/actions/$tab', params: { tab: 'actions' } });
		}
	},
	validateSearch: actionsTabSearchSchema,
	component: ActionsTabRoute,
});

function ActionsTabRoute() {
	const { tab } = Route.useParams();
	return <ActionsShell tab={tab as ActionsTabId} />;
}
