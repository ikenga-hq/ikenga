// The projects other people shared with you (`access_shares_list`), each with
// Open. Opening switches the transport into share mode (every RPC carries
// `X-Ikenga-Share`, every WebSocket `?share=`) and lands on the project
// (G-ACCESS §4.5.2, P-28). What shows while one is open is `share-session.tsx`.
//
// No Explorer change in v1 (P-28): the shared project is the only project a
// share request can see, so the app simply shows it. The project switcher
// (title-row chip and the ⌘P palette) now also lists shares — see
// `./use-shared-projects` — and reuses `openShare` / `leaveShare` below
// rather than owning any share-mode logic of its own.

import { Folder } from 'lucide-react';
import { PanelButton } from '@/components/ui/panel-button';
import { accessSharesList } from '@/lib/access/client';
import { ROLE_NAMES } from '@/lib/access/words';
import { projectSetActive } from '@/lib/tauri-cmd';
import { currentShare, type ShareSelection, setShareMode } from '@/lib/transport';
import { SettingsCard } from '@/shell/settings/section';

import { LoadFailed, PersonRow } from './parts';
import { markShareLanding } from './share-landing';
import { readOnlyLine } from './share-session';
import { useLoaded } from './use-loaded';
import { day } from './when';

export { leaveShare } from './share-session';

/** `access_shares_list`'s `ShareView` (§9.1). */
export interface ShareView {
	projectKey: string;
	ownerPrincipalId: string;
	ownerUsername: string | null;
	projectId: string;
	projectName: string;
	role: 'operator' | 'reviewer' | 'guest';
	scope: 'project' | 'artifact';
	artifactPath: string | null;
	expiresAt: number | null;
	addedAt: number;
	/** The owner's access was ended. Absent on older servers. */
	readOnly?: boolean;
}

/** The transport's selection for a share. */
export function selectionOf(v: ShareView): ShareSelection {
	return {
		projectKey: v.projectKey,
		projectId: v.projectId,
		projectName: v.projectName,
		ownerUsername: v.ownerUsername,
		role: v.role,
		scope: v.scope,
		artifactPath: v.artifactPath,
		readOnly: v.readOnly === true,
	};
}

/** Open a share: select it, then land on the project (a full reload, so
 *  every cache and socket starts over inside the share). */
export function openShare(v: ShareView | ShareSelection): void {
	const sel = 'ownerPrincipalId' in v ? selectionOf(v) : v;
	setShareMode(sel);
	// An artifact-scope share lands on its file once the app has reloaded.
	markShareLanding(sel.projectKey, sel.scope);
	if (typeof window !== 'undefined') window.location.assign('/');
}

/** Pick one of your own projects from a switcher. Inside a share this leaves
 *  the share first, then sets the active project over the (now non-share)
 *  transport and reloads to `/` — the reload rehydrates the store. It must not
 *  go through the store's `setActiveProject`: the store's active id is the
 *  shared project's id, so picking an own project with the same id would hit
 *  its `prev === id` early return and silently do nothing. */
export async function pickOwnProject(
	id: string,
	setActiveProject: (id: string) => Promise<unknown>
): Promise<void> {
	if (!currentShare()) {
		await setActiveProject(id);
		return;
	}
	setShareMode(null);
	await openOwnProject(id);
}

/** Open a project that this page's own list may not hold yet: the reload
 *  reads everything anew. */
export async function openOwnProject(id: string): Promise<void> {
	try {
		await projectSetActive(id);
	} catch {
		// The reload lands on whatever is active.
	}
	if (typeof window !== 'undefined') window.location.assign('/');
}

/** Nothing shared, no section. Couldn't read it: it says so. */
export function SharedWithYou() {
	const shares = useLoaded('shares', () => accessSharesList() as Promise<ShareView[]>);
	if (!shares.error && !shares.data?.length) return null;
	const now = Date.now();
	return (
		<div data-state="shared-with-you">
			<SettingsCard title="Shared with you" flush={!shares.data?.length}>
				{shares.error && <LoadFailed what="what others shared with you" list={shares} />}
				{(shares.data ?? []).map((s) => (
					<PersonRow
						key={s.projectKey}
						mark={<Folder aria-hidden className="h-4 w-4 text-muted-foreground" />}
						title={s.projectName}
						action={
							<PanelButton
								kind="outline"
								aria-label={`Open ${s.projectName}`}
								onClick={() => openShare(s)}
							>
								Open
							</PanelButton>
						}
					>
						From {s.ownerUsername ?? 'someone on this server'}. You’re{' '}
						{s.role === 'operator' ? 'an' : 'a'} {ROLE_NAMES[s.role]}
						{s.scope === 'artifact' && s.artifactPath ? ` on ${s.artifactPath}` : ''}
						{s.expiresAt ? `, until ${day(s.expiresAt, now)}` : ''}.
						{s.readOnly && ` ${readOnlyLine(s.ownerUsername)}`}
					</PersonRow>
				))}
			</SettingsCard>
		</div>
	);
}
