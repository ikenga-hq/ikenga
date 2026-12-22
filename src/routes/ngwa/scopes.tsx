// /ngwa/scopes — Compare across projects, or across engines (`by=engines`).
//
// Reached from the sidebar; the address keeps its old name so links hold. The
// writers live in `lib/ngwa/use-ngwa-actions`, shared with the list and the
// item's page, and every change re-reads what is installed.

import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useIsFetching } from '@tanstack/react-query';
import { z } from 'zod';
import { groupFromParam } from '@/lib/ngwa/location';
import { ngwaSnapshotQueryKey, useNgwaSnapshot } from '@/lib/ngwa/use-ngwa-snapshot';
import { useNgwaScopeActions, useNgwaScopeColumns } from '@/lib/ngwa/use-ngwa-actions';
import { NgwaScopesSurface } from '@/shell/ngwa/ngwa-scopes-surface';
import '@/shell/ngwa/ngwa.css';

const text = z.coerce.string().optional().catch(undefined);
const scopesSearchSchema = z.object({
	/** `engines`, or projects. */
	by: text,
	/** `differences`, or everything. */
	only: text,
	kind: text,
	/** `personal` or a project id: that column comes first. */
	scope: text,
	search: text,
});

function NgwaScopesPage() {
	const search = Route.useSearch();
	const navigate = useNavigate();
	const { items, unreadableSources, isLoading, error, refetch } = useNgwaSnapshot();
	const refreshing = useIsFetching({ queryKey: ngwaSnapshotQueryKey }) > 0;
	// The writers, the scope columns and the resolved home are shared with the
	// Installed tab and the item detail (`lib/ngwa/use-ngwa-actions`).
	const { scopes, homeDir } = useNgwaScopeColumns();
	const actions = useNgwaScopeActions();

	const focusScope =
		search.scope === undefined
			? undefined
			: search.scope === 'personal'
				? 'personal'
				: `project:${search.scope}`;

	const change = (next: Partial<z.infer<typeof scopesSearchSchema>>) =>
		void navigate({
			to: '/ngwa/scopes',
			search: (prev) => ({ ...prev, ...next }),
			replace: true,
		});

	return (
		<NgwaScopesSurface
			items={items}
			isLoading={isLoading}
			error={error}
			unreadableSources={unreadableSources}
			scopes={scopes}
			homeDir={homeDir}
			actions={actions}
			by={search.by === 'engines' ? 'engines' : 'projects'}
			onBy={(by) => change({ by: by === 'engines' ? by : undefined })}
			onlyDifferent={search.only === 'differences'}
			onOnlyDifferent={(only) => change({ only: only ? 'differences' : undefined })}
			group={groupFromParam(search.kind)}
			search={search.search}
			onShowAll={() => change({ kind: undefined, search: undefined })}
			focusScope={focusScope}
			refreshing={refreshing}
			onRetry={refetch}
			onOpenItem={(it) =>
				void navigate({ to: '/ngwa/item/$itemId', params: { itemId: it.id } })
			}
		/>
	);
}

export const Route = createFileRoute('/ngwa/scopes')({
	component: NgwaScopesPage,
	validateSearch: scopesSearchSchema,
});
