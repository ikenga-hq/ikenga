// Settings › People › Links to files: every link you made, whether it still
// works and how often it was opened. A server admin can also see someone
// else's, or everyone's.
//
// A link's address is never listed: the server keeps only a fingerprint of
// it. The page can say a link was opened, not by whom.

import { useState } from 'react';

import { cn } from '@/components/ui/utils';
import {
	type AccessStatus,
	type AdminFileLinkView,
	accessFileLinkAdminRevoke,
	accessFileLinkRevoke,
	accessFileLinksAdminList,
	accessFileLinksList,
	type FileLinkView,
	parseAccessError,
} from '@/lib/access/client';
import { joinWords } from '@/lib/access/words';
import { currentShare } from '@/lib/transport';
import { useNow } from '@/lib/use-now';
import { PanelButton } from '@/components/ui/panel-button';
import { SELECT, SettingsBody, SettingsCard, State } from '@/shell/settings/section';

import {
	canRevoke,
	isLinksAdmin,
	linkState,
	linkSubLine,
	openedText,
	ownersOf,
	stopsWorking,
} from './file-link-model';
import { D05_FOCUS } from './focus';
import { PeopleTabs } from './frame';
import { useAccessStatus } from './members-model';
import {
	CELL,
	CELL_ACT,
	ConfirmDialog,
	EmptyCard,
	FIELD_ERROR,
	HINT,
	ListLoading,
	LoadFailed,
	Note,
	notDone,
	ROW,
	serverName,
	Table,
	whyFailed,
} from './parts';
import { useLoaded } from './use-loaded';

type AnyLink = FileLinkView &
	Partial<Pick<AdminFileLinkView, 'ownerPrincipalId' | 'ownerUsername'>>;

export function LinksTab({ owner }: { owner?: string }) {
	const { status, tier, loaded, read } = useAccessStatus();
	return (
		<div data-setting="file-links" data-state="file-links" className={D05_FOCUS}>
			<SettingsBody>
				<PeopleTabs />
				{!loaded ? (
					<ListLoading what="your links" slow={read.slow} />
				) : !status && tier === 't1' ? (
					<LoadFailed what="your links" list={read} />
				) : (
					<Links status={status} owner={owner} />
				)}
			</SettingsBody>
		</div>
	);
}

function Links({ status, owner }: { status: AccessStatus | null; owner?: string }) {
	if (status?.tier !== 't1') {
		return (
			<Note tone="info" title="Links to files need an Ikenga server">
				Nobody can open a file here from outside. On a server with accounts you can share a single
				file with someone who has none.
			</Note>
		);
	}
	if (currentShare() || status.share) {
		return (
			<Note tone="info" title="Your links are in your own workspace">
				Leave this shared project to see them. Links are made from your own files.
			</Note>
		);
	}
	if (!status.fileLinksEnabled) {
		return (
			<Note tone="info" title={`Links to files are off on ${serverName()}`}>
				Whoever runs it can turn them on when the server starts, with{' '}
				<code className="font-mono text-xs text-foreground">--file-links</code>.
			</Note>
		);
	}
	if (!status.adminStrength) {
		return (
			<Note tone="info" title="This device can’t manage links to files">
				It needs full control. You can also sign in with your password instead.
			</Note>
		);
	}
	return <LinkList status={status} owner={owner} />;
}

/** `me`, another account's id, or everyone. */
const EVERYONE = 'everyone';

function LinkList({ status, owner }: { status: AccessStatus; owner?: string }) {
	const me = status.principal.principalId;
	const admin = isLinksAdmin(status);
	const [whose, setWhose] = useState(admin && owner ? owner : me);
	const [ended, setEnded] = useState(false);
	const now = useNow(30_000);
	const mine = whose === me;
	const list = useLoaded<AnyLink[]>(`${whose}:${mine || ended}`, async () => {
		if (mine) return (await accessFileLinksList()).links;
		const args = whose === EVERYONE ? {} : { ownerPrincipalId: whose };
		return (await accessFileLinksAdminList({ ...args, includeEnded: ended })).links;
	});
	const all = useLoaded(admin ? 'owners' : null, () =>
		accessFileLinksAdminList({ includeEnded: true })
	);
	const [asking, setAsking] = useState<AnyLink | 'all' | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [said, setSaid] = useState('');

	const owners = ownersOf(all.data?.links ?? []).filter((o) => o.id !== me);
	if (whose !== me && whose !== EVERYONE && !owners.some((o) => o.id === whose)) {
		owners.push({ id: whose, name: 'Someone with no links' });
	}
	const theirName = owners.find((o) => o.id === whose)?.name ?? '';
	const shown = (list.data ?? []).filter((l) => ended || canRevoke(l));
	const on = (list.data ?? []).filter(canRevoke);

	const off = (ids: readonly string[], by: 'owner' | 'admin') => {
		const at = Date.now();
		list.patch((rows) =>
			rows.map((l) =>
				ids.includes(l.linkId)
					? { ...l, state: 'revoked', revokedAt: at, revokedReason: by, lockedUntil: null }
					: l
			)
		);
	};
	const finish = (words: string) => {
		setSaid(words);
		setAsking(null);
	};
	const turnOff = async (l: AnyLink) => {
		setBusy(true);
		setError(null);
		try {
			if (mine) await accessFileLinkRevoke(l.linkId);
			else await accessFileLinkAdminRevoke({ linkId: l.linkId });
			off([l.linkId], mine ? 'owner' : 'admin');
			finish(`The link to ${l.name} is off.`);
		} catch (e) {
			setError(notDone(`The link to ${l.name} still works.`, parseAccessError(e)));
		} finally {
			setBusy(false);
			void list.reload();
		}
	};
	/** Your own go one at a time: the server has no single command for that. */
	const turnOffAll = async () => {
		setBusy(true);
		setError(null);
		try {
			if (!mine) {
				await accessFileLinkAdminRevoke({ ownerPrincipalId: whose });
				off(
					on.map((l) => l.linkId),
					'admin'
				);
				finish(`All of ${theirName}’s links are off.`);
				return;
			}
			const left: { name: string; why: string }[] = [];
			for (const l of on) {
				try {
					await accessFileLinkRevoke(l.linkId);
					off([l.linkId], 'owner');
				} catch (e) {
					left.push({ name: l.name, why: whyFailed(parseAccessError(e)) });
				}
			}
			if (left.length === 0) finish('All your links are off.');
			else {
				setError(
					`${left.length} of ${on.length} may still be on: ${joinWords(left.map((l) => l.name))}. ${left[0]?.why}`
				);
			}
		} catch (e) {
			setError(notDone(`${theirName}’s links are still on.`, parseAccessError(e)));
		} finally {
			setBusy(false);
			void list.reload();
		}
	};

	const locked = busy || list.error !== null;
	return (
		<SettingsCard
			title="Links to files"
			flush
			aside={
				<>
					<label className="flex items-center gap-2 text-[13px] text-foreground">
						<input
							type="checkbox"
							checked={ended}
							onChange={(e) => setEnded(e.target.checked)}
							className="h-4 w-4 accent-[var(--fg)]"
						/>
						Show ended
					</label>
					{admin && (
						<select
							aria-label="Whose links"
							value={whose}
							onChange={(e) => {
								setWhose(e.target.value);
								setError(null);
							}}
							className={SELECT}
						>
							<option value={me}>Your links</option>
							{owners.map((o) => (
								<option key={o.id} value={o.id}>
									{o.name}
								</option>
							))}
							<option value={EVERYONE}>Everyone’s links</option>
						</select>
					)}
					{whose !== EVERYONE && on.length > 0 && (
						<PanelButton
							kind="outline"
							disabled={locked}
							onClick={() => {
								setError(null);
								setAsking('all');
							}}
						>
							Turn off all
						</PanelButton>
					)}
				</>
			}
		>
			<div className="flex flex-col gap-2">
				<LoadFailed what={mine ? 'your links' : 'these links'} list={list} />
				{all.error && (
					<p role="alert" className={FIELD_ERROR}>
						Couldn’t read who else has links. {whyFailed(all.error)}
					</p>
				)}
				{!list.data ? (
					!list.error && <ListLoading what="links" slow={list.slow} />
				) : shown.length === 0 ? (
					!list.error && (
						<EmptyCard
							title={
								list.data.length > 0 || !ended ? 'No links are on' : 'No links in the last 30 days'
							}
						>
							{mine
								? 'To make one, choose Share… on a file. Anyone you send the link to can open that one file.'
								: 'Nobody outside can open a file from here with a link.'}
						</EmptyCard>
					)
				) : (
					<Table
						label="Links to files"
						columns={[
							'File',
							...(whose === EVERYONE ? ['Made by'] : []),
							'State',
							'Stops working',
							'Opened',
							'Change',
						]}
					>
						{shown.map((l) => (
							<tr key={l.linkId} data-link-state={l.state} className={ROW}>
								<td className={cn(CELL, 'min-w-40')}>
									<span className="block font-medium">{l.name}</span>
									<span className="block text-xs text-muted-foreground">{linkSubLine(l)}</span>
								</td>
								{whose === EVERYONE && (
									<td className={CELL}>{l.ownerUsername ?? 'A removed account'}</td>
								)}
								<td className={CELL}>
									<State
										tone={l.state === 'live' ? 'live' : l.state === 'locked' ? 'needs' : 'quiet'}
									>
										{linkState(l)}
									</State>
								</td>
								<td className={CELL}>{stopsWorking(l, now)}</td>
								<td className={CELL}>
									{openedText(l, now)}
									{l.downloadCount > 0 && (
										<span className="block text-xs text-muted-foreground">
											{l.downloadCount} download{l.downloadCount === 1 ? '' : 's'}
										</span>
									)}
								</td>
								<td className={CELL_ACT}>
									{canRevoke(l) ? (
										<PanelButton
											kind="quiet"
											disabled={locked}
											aria-label={`Turn off the link to ${l.name}`}
											onClick={() => {
												setError(null);
												setAsking(l);
											}}
										>
											Turn off
										</PanelButton>
									) : (
										'Ended'
									)}
								</td>
							</tr>
						))}
					</Table>
				)}
				{shown.length > 0 && (
					<p className={HINT}>
						“Opened” counts every time a link was used. It can’t say who opened it.
						{ended && mine && ' Links that ended more than 30 days ago aren’t listed.'}
						{shown.some((l) => l.state === 'paused') &&
							' A paused link stopped when its owner’s access to this server ended, and doesn’t start again by itself. To share the file again, make a new link.'}
					</p>
				)}
			</div>
			<p role="status" className="sr-only">
				{said}
			</p>
			<ConfirmDialog
				open={asking !== null}
				state="file-links-off"
				title={
					asking === 'all'
						? `Turn off ${on.length === 1 ? 'the one link' : `all ${on.length} links`}${mine ? '' : ` ${theirName} made`}?`
						: `Turn off the link to ${asking?.name ?? ''}?`
				}
				keep="Keep it on"
				act="Turn off"
				acting="Turning off…"
				busy={busy}
				error={error}
				onClose={() => setAsking(null)}
				onConfirm={() => {
					if (asking === 'all') void turnOffAll();
					else if (asking) void turnOff(asking);
				}}
			>
				<p className="m-0">
					From then on, anyone who opens {asking === 'all' ? 'one of them' : 'it'} sees that the
					link doesn’t work. A copy someone already downloaded stays with them.
				</p>
				<p className="m-0 text-muted-foreground">
					There’s no undo. To share the file again, make a new link.
				</p>
			</ConfirmDialog>
		</SettingsCard>
	);
}
