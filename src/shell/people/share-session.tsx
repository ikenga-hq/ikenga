// Working in a project someone shared with you (G-ACCESS §4.5.2, P-28).
//
// - `ShareStrip`: whose project it is, and the way back. A line under the title
//   bar (`BannerSlot`); a root without a workspace floats it on top.
// - `ShareSession`: mounted by every browser boot root. It opens the shared
//   file on arrival, and covers the window once the access has ended: what was
//   on screen isn't theirs to see any more.
//
// `ReauthOverlay` loads this before the credential is known, so nothing here
// may talk to the server while the page loads.

import { Folder } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { CoverPage, WideButton } from '@/components/ui/outside-page';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import { ROLE_NAMES } from '@/lib/access/words';
import {
	currentShare,
	invoke,
	onShareEnded,
	onShareModeChange,
	type ShareSelection,
	setShareMode,
} from '@/lib/transport';
import { connectionStateStore } from '@/lib/transport/connection-state';

import { consumeShareLanding, openSharedArtifact } from './share-landing';

/** Leave share mode and go back to your own workspace. */
export function leaveShare(): void {
	setShareMode(null);
	if (typeof window !== 'undefined') window.location.assign('/settings/members');
}

function useShare(): ShareSelection | null {
	const [share, setShare] = useState<ShareSelection | null>(() => currentShare());
	useEffect(() => onShareModeChange(setShare), []);
	return share;
}

/** "You're a Reviewer on docs/brief.md." What the role allows is the owner's to
 *  change, so it isn't guessed here. */
export function roleLine(s: ShareSelection): string {
	const role = `You’re ${s.role === 'operator' ? 'an' : 'a'} ${ROLE_NAMES[s.role]}`;
	return s.scope === 'artifact' && s.artifactPath ? `${role} on ${s.artifactPath}.` : `${role}.`;
}

/** While the owner's access is ended, whatever the role. */
export function readOnlyLine(owner: string | null): string {
	return `You can only read it for now: ${owner ?? 'its owner'} no longer has access to this server.`;
}

/** The owner's access may have ended, or come back, since the project was
 *  opened here. */
async function rereadReadOnly(projectKey: string): Promise<void> {
	const shares = await invoke<{ projectKey: string; readOnly?: boolean }[]>(
		'access_shares_list',
		{}
	);
	const share = currentShare();
	const mine = shares.find((s) => s.projectKey === projectKey);
	if (!mine || share?.projectKey !== projectKey) return;
	const readOnly = mine.readOnly === true;
	if (readOnly !== (share.readOnly === true)) setShareMode({ ...share, readOnly });
}

export function ShareStrip({ floating = false }: { floating?: boolean }) {
	const share = useShare();
	if (!share) return null;
	return (
		<section
			data-state="share-mode"
			aria-label="Shared project"
			className={cn(
				'flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 bg-[var(--bg-raised)] px-4 py-1.5 text-[13px] text-foreground',
				floating
					? 'fixed inset-x-2 top-2 z-40 rounded-[var(--radius-md)] border border-[var(--edge)] shadow-md'
					: 'border-b border-border'
			)}
		>
			<Folder aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
			<p className="m-0 min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
				<b className="font-semibold">
					{share.ownerUsername ? `Shared by ${share.ownerUsername}.` : 'A shared project.'}
				</b>{' '}
				<span className="text-muted-foreground">
					{share.readOnly ? readOnlyLine(share.ownerUsername) : roleLine(share)}
				</span>
			</p>
			<PanelButton kind="outline" onClick={leaveShare}>
				Back to my projects
			</PanelButton>
		</section>
	);
}

export function ShareSession({ strip = false }: { strip?: boolean }) {
	const share = useShare();
	const [ended, setEnded] = useState<ShareSelection | null>(null);
	useEffect(() => onShareEnded(setEnded), []);

	const landKey = share?.scope === 'artifact' ? share.artifactPath : null;
	const project = share?.projectKey;
	useEffect(() => {
		if (!landKey || !project) return;
		if (consumeShareLanding(project)) void openSharedArtifact(landKey).catch(() => {});
	}, [landKey, project]);

	// The server closes a project's sockets when a role or a membership changes.
	// One question tells which: if the access is gone, the answer ends the share.
	const asked = useRef(false);
	useEffect(() => {
		if (!project) return;
		return connectionStateStore.subscribe(({ access }) => {
			if (access?.kind !== 'caps_changed') {
				asked.current = false;
				return;
			}
			if (asked.current) return;
			asked.current = true;
			void invoke('access_status', {})
				.then(() => rereadReadOnly(project))
				.catch(() => {});
		});
	}, [project]);

	if (ended && ended.projectKey === project) return <ShareEnded share={ended} />;
	return strip ? <ShareStrip floating /> : null;
}

function ShareEnded({ share }: { share: ShareSelection }) {
	return (
		<CoverPage
			state="share-ended"
			title={`You no longer have access to ${share.projectName}`}
			lede={`It ended, or someone removed it. To come back, ask ${
				share.ownerUsername ?? 'the person who invited you'
			} for a new invitation.`}
		>
			<WideButton kind="primary" onClick={leaveShare}>
				Back to my projects
			</WideButton>
		</CoverPage>
	);
}
