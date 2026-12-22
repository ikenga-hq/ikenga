// The paired devices, how this computer is reached, and who may answer:
// read once here for the device page and for People on one computer.

import { useCallback, useEffect, useState } from 'react';

import {
	type AccessStatus,
	accessDevicesList,
	accessRoutingGet,
	accessStatus,
	type DeviceView,
} from '@/lib/access/client';
import { type DaemonInfo, isRemoteWebSession, ptyDaemonInfo } from '@/lib/tauri-cmd';

import { buildDevicesView, type DevicesView, type ProbeResult, probeDaemon } from './devices-model';
import { usePairWatch } from './devices-pair-confirm';
import type { RoutingView } from './routing-policy';
import { type Loaded, useLoaded } from './use-loaded';

export interface DeviceFacts {
	devices: DeviceView[];
	/** `null` where they couldn't be read; the list still shows. */
	status: AccessStatus | null;
	routing: RoutingView | null;
}

export function useDevices(): Loaded<DeviceFacts> {
	const revision = usePairWatch((s) => s.revision);
	const list = useLoaded<DeviceFacts>(
		'devices',
		async () => {
			const [devices, status, routing] = await Promise.all([
				accessDevicesList(),
				accessStatus().catch(() => null),
				accessRoutingGet().catch(() => null),
			]);
			return { devices, status, routing };
		},
		15_000
	);
	const { reload } = list;
	useEffect(() => {
		if (revision > 0) void reload();
	}, [revision, reload]);
	return list;
}

export function useDevicesView(): {
	view: DevicesView | null;
	refreshing: boolean;
	refresh: () => Promise<void>;
} {
	const [seen, setSeen] = useState<{ info: DaemonInfo | null; probe: ProbeResult } | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const remote = isRemoteWebSession();

	const refresh = useCallback(async () => {
		setRefreshing(true);
		try {
			if (remote) {
				setSeen({ info: null, probe: await probeDaemon(window.location.origin) });
				return;
			}
			const info = await ptyDaemonInfo();
			const serves = info?.available && info.mode === 'persistent' && info.httpUrl;
			setSeen({ info, probe: serves ? await probeDaemon(info.httpUrl) : 'skipped' });
		} finally {
			setRefreshing(false);
		}
	}, [remote]);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	const view = seen
		? buildDevicesView(
				seen.info,
				remote
					? {
							origin: window.location.origin,
							hostname: window.location.hostname,
							hasToken: true,
						}
					: null,
				seen.probe
			)
		: null;
	return { view, refreshing, refresh };
}
