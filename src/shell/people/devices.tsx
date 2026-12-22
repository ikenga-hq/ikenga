// Settings › Phone and other devices: every paired device, what it may do,
// when it was last seen, and how this computer is reached.
//
// The server decides who may change any of this. A device below full control
// gets only its own row back, so this page never reads that as "no others".

import { Link } from '@tanstack/react-router';
import { ChevronDown, Laptop, Plus, Smartphone } from 'lucide-react';
import { useId, useRef, useState } from 'react';

import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { TIER_CAPS, type Tier } from '@/lib/access/caps.gen';
import {
	accessDeviceRevoke,
	accessDeviceSetTier,
	type DeviceView,
	parseAccessError,
} from '@/lib/access/client';
import { joinWords, TIER_CHOICES, TIER_WORDS } from '@/lib/access/words';
import { isBrowserHost } from '@/lib/transport';
import { useNow } from '@/lib/use-now';
import { PanelButton } from '@/components/ui/panel-button';
import { PageAction } from '@/shell/settings/header';
import { SettingsBody, SettingsCard, SettingsRow, State } from '@/shell/settings/section';

import {
	type DevicesView,
	deviceSubLine,
	EXPOSURE_COPY,
	isPhone,
	onlyAnswerer,
	openNow,
	pairedCount,
	UNUSED_DAYS,
} from './devices-model';
import { PairSheet } from './devices-pair-sheet';
import { D05_FOCUS } from './focus';
import {
	CELL,
	CELL_MENU,
	CELL_QUIET,
	ChoiceMenu,
	ConfirmDialog,
	EmptyCard,
	FIELD_ERROR,
	HINT,
	HowToReach,
	ListLoading,
	LoadFailed,
	Note,
	notDone,
	ROW,
	Table,
} from './parts';
import { routingNote } from './routing-policy';
import { type DeviceFacts, useDevices, useDevicesView } from './use-devices';
import type { Loaded } from './use-loaded';
import { ago, capital } from './when';

export const NEEDS_FULL_CONTROL = 'Only this computer or a device with full control can do this.';

export function DevicesTab() {
	const root = useRef<HTMLDivElement>(null);
	const { view, refreshing, refresh } = useDevicesView();
	const list = useDevices();
	const [pairing, setPairing] = useState(false);
	const mayChange = list.data !== null && !list.error && list.data.status?.adminStrength !== false;
	const limited = list.data?.status?.adminStrength === false;
	const alone = list.data !== null && pairedCount(list.data.devices) === 0;
	const pair = (
		<PanelButton kind="primary" disabled={!mayChange} onClick={() => setPairing(true)}>
			<Plus aria-hidden className="mr-1.5 h-4 w-4" />
			Pair a device
		</PanelButton>
	);
	return (
		<div ref={root} data-state="devices" className={D05_FOCUS}>
			<SettingsBody>
				<PageAction near={root}>{pair}</PageAction>
				{view?.run === 'stopped' && (
					<Note
						tone="info"
						data-remote-access="off"
						title="Other devices can’t connect right now"
						action={
							<PanelButton kind="outline" disabled={refreshing} onClick={() => void refresh()}>
								Check again
							</PanelButton>
						}
					>
						{view.runNote} Paired devices stay paired.
					</Note>
				)}
				<SettingsCard
					title="Paired devices"
					anchor="devices"
					flush
					aside={list.at !== null && !list.error && <Checked at={list.at} />}
				>
					<div className="flex flex-col gap-2">
						{limited && (
							<Note tone="info" title="This device sees only itself">
								It needs full control to see or change the others.
							</Note>
						)}
						<LoadFailed what="your devices" list={list} />
						{list.data ? (
							<DeviceTable list={list} mayChange={mayChange} />
						) : (
							!list.error && <ListLoading what="your devices" slow={list.slow} />
						)}
						{alone && !list.error && !limited && (
							<EmptyCard
								title="No other devices"
								action={
									<PanelButton
										kind="outline"
										disabled={!mayChange}
										onClick={() => setPairing(true)}
									>
										Pair a device
									</PanelButton>
								}
							>
								Pair your phone to watch agents and answer them away from this desk.
							</EmptyCard>
						)}
						{!alone && list.data && (
							<p className={HINT}>
								A device nobody uses for {UNUSED_DAYS} days loses access and has to be paired again.
							</p>
						)}
					</div>
				</SettingsCard>
				<Reaching view={view} refreshing={refreshing} onCheck={refresh} facts={list.data} />
			</SettingsBody>
			{view && <PairSheet open={pairing} onOpenChange={setPairing} view={view} />}
		</div>
	);
}

function Checked({ at }: { at: number }) {
	const now = useNow(5_000);
	const s = Math.max(0, Math.round((now - at) / 1000));
	return <span>Checked {s < 5 || s >= 60 ? ago(at, now) : `${s} seconds ago`}</span>;
}

/** Whether `tier` takes something away from what `device` may do now. */
function losesAnswer(device: DeviceView, tier: Tier): boolean {
	return TIER_CAPS[device.tier].includes('approve') && !TIER_CAPS[tier].includes('approve');
}

function DeviceTable({ list, mayChange }: { list: Loaded<DeviceFacts>; mayChange: boolean }) {
	const now = useNow(30_000);
	const [removing, setRemoving] = useState<DeviceView | null>(null);
	const [lowering, setLowering] = useState<{ device: DeviceView; tier: Tier } | null>(null);
	const [saving, setSaving] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [said, setSaid] = useState('');
	const { devices, routing } = list.data!;

	const setTier = async (d: DeviceView, tier: Tier) => {
		setSaving(d.deviceId);
		setError(null);
		try {
			await accessDeviceSetTier(d.deviceId, tier);
			list.patch((f) => ({
				...f,
				devices: f.devices.map((x) => (x.deviceId === d.deviceId ? { ...x, tier } : x)),
			}));
			setSaid(`${d.name} may now ${TIER_WORDS[tier].may}.`);
			setLowering(null);
		} catch (e) {
			setError(notDone(`${d.name} wasn’t changed.`, parseAccessError(e)));
		} finally {
			setSaving(null);
			void list.reload();
		}
	};
	const pick = (device: DeviceView, tier: Tier) => {
		if (tier === device.tier) return;
		setError(null);
		const locksItselfOut = device.thisDevice && device.tier === 'full';
		const nobodyLeft = losesAnswer(device, tier) && onlyAnswerer(routing, device);
		if (locksItselfOut || nobodyLeft) setLowering({ device, tier });
		else void setTier(device, tier);
	};
	const remove = async (d: DeviceView) => {
		setSaving(d.deviceId);
		setError(null);
		try {
			await accessDeviceRevoke(d.deviceId);
			list.patch((f) => ({ ...f, devices: f.devices.filter((x) => x.deviceId !== d.deviceId) }));
			setSaid(`${d.name} no longer has access.`);
			setRemoving(null);
		} catch (e) {
			setError(notDone(`${d.name} still has access.`, parseAccessError(e)));
		} finally {
			setSaving(null);
			void list.reload();
		}
	};

	return (
		<>
			<Table
				label="Paired devices"
				columns={['Device', 'What it may do', 'Last seen', 'Open now', 'Change']}
			>
				{devices.map((d) => {
					const Icon = isPhone(d) ? Smartphone : Laptop;
					const host = d.kind === 'host';
					return (
						<tr key={d.deviceId} data-device-kind={d.kind} className={ROW}>
							<td className={cn(CELL, 'min-w-48')}>
								<span className="flex items-center gap-3">
									<Icon aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
									<span>
										<span className="block font-medium">{d.name}</span>
										<span className="block text-xs text-muted-foreground">
											{deviceSubLine(d, now)}
										</span>
									</span>
								</span>
							</td>
							<td className={CELL}>
								{host || !mayChange ? (
									TIER_WORDS[d.tier].label
								) : (
									<TierMenu
										device={d}
										disabled={saving !== null}
										onPick={(tier) => pick(d, tier)}
									/>
								)}
							</td>
							<td className={CELL}>
								{d.thisDevice ? (
									<State tone="quiet">Here now</State>
								) : host ? (
									'Always on it'
								) : d.lastSeenAt ? (
									capital(ago(d.lastSeenAt, now))
								) : (
									'Not since pairing'
								)}
								{!host && d.lastSeenAddr && (
									<span className="block font-mono text-xs text-muted-foreground">
										{d.lastSeenAddr}
									</span>
								)}
							</td>
							<td className={d.liveSockets > 0 ? CELL : CELL_QUIET}>{openNow(d)}</td>
							<td className={cn(CELL_QUIET, 'text-right [&>button]:-mr-3')}>
								{host || d.thisDevice ? (
									'Fixed'
								) : (
									<PanelButton
										kind="quiet"
										disabled={!mayChange || saving !== null}
										aria-label={`Remove ${d.name}`}
										onClick={() => {
											setError(null);
											setRemoving(d);
										}}
									>
										Remove
									</PanelButton>
								)}
							</td>
						</tr>
					);
				})}
			</Table>
			<p role="status" className="sr-only">
				{said}
			</p>
			{error && !removing && !lowering && (
				<p role="alert" className={FIELD_ERROR}>
					{error}
				</p>
			)}
			<ConfirmDialog
				open={removing !== null}
				state="devices-revoke"
				title={`Remove ${removing?.name ?? ''}?`}
				keep="Keep it"
				act="Remove"
				acting="Removing…"
				busy={saving !== null}
				error={error}
				onClose={() => setRemoving(null)}
				onConfirm={() => removing && void remove(removing)}
			>
				<p className="m-0">
					It loses access at once and its open connections close. Sessions it was watching keep
					running here.
				</p>
				{removing && onlyAnswerer(routing, removing) && (
					<p className="m-0">
						It’s the only device that may answer requests. After this, nobody can answer from Ikenga
						until you choose again in Permissions.
					</p>
				)}
				<p className="m-0 text-muted-foreground">
					There’s no undo. To use it again, pair it again.
				</p>
			</ConfirmDialog>
			<ConfirmDialog
				open={lowering !== null}
				state="devices-lower"
				title={
					lowering?.device.thisDevice
						? 'Take full control from this device?'
						: `Stop ${lowering?.device.name ?? ''} answering requests?`
				}
				keep="Keep it as it is"
				act="Change it"
				acting="Changing…"
				busy={saving !== null}
				error={error}
				onClose={() => setLowering(null)}
				onConfirm={() => lowering && void setTier(lowering.device, lowering.tier)}
			>
				{lowering?.device.thisDevice && lowering.device.tier === 'full' && (
					<p className="m-0">
						You’re using this device now. It can’t give full control back to itself: you’d need the
						computer Ikenga runs on, or another device with full control.
					</p>
				)}
				{lowering &&
					losesAnswer(lowering.device, lowering.tier) &&
					onlyAnswerer(routing, lowering.device) && (
						<p className="m-0">
							It’s the only device that may answer requests. After this, nobody can answer from
							Ikenga until you choose again in Permissions.
						</p>
					)}
			</ConfirmDialog>
		</>
	);
}

function TierMenu({
	device,
	disabled,
	onPick,
}: {
	device: DeviceView;
	disabled: boolean;
	onPick: (t: Tier) => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<button
					type="button"
					disabled={disabled}
					className={CELL_MENU}
					aria-label={`What ${device.name} may do: ${TIER_WORDS[device.tier].label}`}
				>
					{TIER_WORDS[device.tier].label} <ChevronDown aria-hidden className="h-3.5 w-3.5" />
				</button>
			</DropdownMenuTrigger>
			<ChoiceMenu value={device.tier} options={TIER_CHOICES} onPick={(t) => onPick(t as Tier)} />
		</DropdownMenu>
	);
}

const RUN = {
	running: { tone: 'live', word: 'On' },
	stopped: { tone: 'quiet', word: 'Off' },
	unknown: { tone: 'needs', word: 'Not known' },
} as const;

function Reaching({
	view,
	refreshing,
	onCheck,
	facts,
}: {
	view: DevicesView | null;
	refreshing: boolean;
	onCheck: () => Promise<void>;
	facts: DeviceFacts | null;
}) {
	const [open, setOpen] = useState(false);
	const detailsId = useId();
	return (
		<SettingsCard title="Reaching this computer" anchor="remote-access">
			{view ? (
				<>
					<SettingsRow
						label={
							view.address
								? EXPOSURE_COPY[view.exposure].label
								: view.run === 'unknown'
									? EXPOSURE_COPY.unknown.label
									: 'Nothing is listening for other devices'
						}
						desc={
							<>
								{view.address && (
									<span className="block font-mono text-foreground">{view.address}</span>
								)}
								Chosen when the server starts.
							</>
						}
					>
						<div className="flex flex-wrap items-center gap-2">
							<span role="status" className="mr-1">
								<State tone={RUN[view.run].tone}>{RUN[view.run].word}</State>
							</span>
							<PanelButton kind="outline" disabled={refreshing} onClick={() => void onCheck()}>
								{refreshing ? 'Checking…' : 'Check again'}
							</PanelButton>
							<PanelButton
								kind="quiet"
								aria-expanded={open}
								aria-controls={detailsId}
								onClick={() => setOpen(!open)}
							>
								Details
							</PanelButton>
						</div>
					</SettingsRow>
					<div id={detailsId} hidden={!open} className="px-4 py-3">
						<ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px] text-muted-foreground">
							<li>{view.runNote}</li>
							{view.address && <li>{EXPOSURE_COPY[view.exposure].note}</li>}
							{view.source === 'desktop' && view.pid !== null && (
								<li>
									Process <span className="font-mono text-xs">ikenga-server {view.pid}</span>
								</li>
							)}
							{!view.tailnetAddress && view.source === 'desktop' && (
								<li>
									<HowToReach />
								</li>
							)}
						</ul>
					</div>
				</>
			) : (
				<SettingsRow label="Checking…" />
			)}
			<SettingsRow label="Who may answer requests" desc={<WhoMayAnswer facts={facts} />}>
				<Link
					to="/settings/permissions"
					search={{ show: 'who-may-answer' }}
					className="inline-flex h-8 items-center rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-raised)] px-3 text-[13px] font-medium text-foreground hover:bg-[var(--bg-sunken)]"
				>
					Open Permissions
				</Link>
			</SettingsRow>
		</SettingsCard>
	);
}

function WhoMayAnswer({ facts }: { facts: DeviceFacts | null }) {
	if (!facts?.routing) return <>Set in Permissions.</>;
	const limited = facts.status?.adminStrength === false;
	const note = routingNote(facts.routing, facts.devices, facts.status?.credential.deviceId ?? null);
	if (note.kind === 'here') return <>Only {note.device}.</>;
	if (note.kind === 'elsewhere') {
		return note.device ? (
			<>Only {note.device}.</>
		) : (
			<>Only a device that isn’t paired any more, so nobody can. Choose again in Permissions.</>
		);
	}
	// A device below full control isn't told about the others.
	if (limited) return <>This computer, and any paired device that may answer.</>;
	const base = isBrowserHost() ? 'The computer Ikenga runs on' : 'This computer';
	return <>{joinWords([base, ...note.approvers])}.</>;
}
