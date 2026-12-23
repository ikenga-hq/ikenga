// "Shared with you" and share mode — G-ACCESS §4.5.2, WP-76 (P-28).
//
// - `SharedWithYou`: the Members tab block listing the projects other people
//   shared with this principal (`access_shares_list`), each with **Open**.
//   Open switches the transport into share mode (every RPC carries
//   `X-Ikenga-Share`, every WebSocket `?share=`) and lands on the project.
// - `ShareModeBanner`: while a share is open, "royalti-co · shared by ada ·
//   Reviewer" with **Leave shared project**. Mounted through `ReauthOverlay`,
//   the session chrome every browser boot root already renders.
//
// No Explorer change in v1 (P-28): the shared project is the only project a
// share request can see, so the app simply shows it. The project switcher
// (title-row chip and the ⌘P palette) now also lists shares — see
// `./use-shared-projects` — and reuses `openShare` / `leaveShare` below
// rather than owning any share-mode logic of its own.

import { Folder, LogOut, Users } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { accessSharesList } from '@/lib/access/client';
import { ROLE_NAMES } from '@/lib/access/words';
import { projectSetActive } from '@/lib/tauri-cmd';
import {
	currentShare,
	onShareModeChange,
	type ShareSelection,
	setShareMode,
} from '@/lib/transport';

import { PanelButton } from '@/components/ui/panel-button';
import { SettingsCard } from '@/shell/settings/section';

import { LoadFailed, PersonRow } from './parts';
import { consumeShareLanding, markShareLanding, openSharedArtifact } from './share-landing';
import { useLoaded } from './use-loaded';
import { day } from './when';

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
	};
}

/** "royalti-co · shared by ada · Reviewer" (§4.5.2). */
export function bannerLine(s: ShareSelection): string {
	const by = s.ownerUsername ? ` · shared by ${s.ownerUsername}` : '';
	const what = s.scope === 'artifact' && s.artifactPath ? ` · ${s.artifactPath}` : '';
	return `${s.projectName}${by} · ${ROLE_NAMES[s.role]}${what}`;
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

/** Leave share mode and go back to your own workspace. */
export function leaveShare(): void {
	setShareMode(null);
	if (typeof window !== 'undefined') window.location.assign('/settings/members');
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
	try {
		await projectSetActive(id);
	} catch {
		// Still leave the share; the reload lands on whatever is active.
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
					</PersonRow>
				))}
			</SettingsCard>
		</div>
	);
}

/** The share-mode strip (§4.5.2). Renders nothing outside a share. */
export function ShareModeBanner() {
	const [share, setShare] = useState<ShareSelection | null>(() => currentShare());
	useEffect(() => onShareModeChange(setShare), []);
	const landKey = share?.scope === 'artifact' ? share.artifactPath : null;
	const landProject = share?.projectKey;
	useEffect(() => {
		if (!landKey || !landProject) return;
		if (consumeShareLanding(landProject)) void openSharedArtifact(landKey).catch(() => {});
	}, [landKey, landProject]);
	if (!share) return null;
	return (
		<div
			data-state="share-mode"
			role="status"
			className="pointer-events-none fixed inset-x-0 top-0 z-40 flex justify-center"
		>
			<div className="pointer-events-auto mt-1 flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-surface)] px-3 py-1 text-[length:var(--text-micro)] text-[var(--fg)] shadow-md">
				<Users className="h-3 w-3 text-[var(--fg-muted)]" />
				<span>{bannerLine(share)}</span>
				<Button type="button" size="xs" variant="ghost" onClick={leaveShare}>
					<LogOut /> Leave shared project
				</Button>
			</div>
		</div>
	);
}
