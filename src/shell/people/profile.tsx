// Settings › Profile and app lock: your name here, the computer, and the lock.
// On a server with accounts, a signed-in browser also has its account.
//
// The name is the one from first run (`useShellStore().userName`). The rest of
// "You" is what the operating system says: the user, the host and its system.

import { useEffect, useId, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { useShellStore } from '@/lib/shell/shell-store';
import { osUsername } from '@/lib/tauri-cmd';

import { isBrowserHost } from '@/lib/transport';
import { isT1Session } from '@/lib/transport/t1-session';
import { SettingsBody, SettingsCard, SettingsRow } from '@/shell/settings/section';

import { AccountBlock } from './account';
import { AppLockBlock } from './app-lock-settings';
import { startAppLockSync, useAppLockStore } from './app-lock-store';
import { D05_FOCUS } from './focus';
import { FIELD } from './parts';

export function ProfileTab() {
	return (
		<div data-state={isT1Session() ? 'profile-account' : 'profile'} className={D05_FOCUS}>
			<SettingsBody>
				<LocalProfileBlock />
				{isT1Session() && <AccountBlock />}
				<AppLockBlock />
			</SettingsBody>
		</div>
	);
}

function LocalProfileBlock() {
	useEffect(() => startAppLockSync(), []);
	const userName = useShellStore((s) => s.userName);
	const setUserName = useShellStore((s) => s.setUserName);
	const status = useAppLockStore((s) => s.status);
	const [draft, setDraft] = useState(userName);
	const [osUser, setOsUser] = useState<string | null>(null);
	const nameId = useId();

	useEffect(() => setDraft(userName), [userName]);
	useEffect(() => {
		let cancelled = false;
		osUsername()
			.then((name) => {
				if (!cancelled) setOsUser(name);
			})
			.catch(() => {
				if (!cancelled) setOsUser(null);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const commit = () => {
		if (draft.trim() !== userName) setUserName(draft);
	};

	return (
		<SettingsCard title="You" anchor="profile">
			<SettingsRow
				label={<label htmlFor={nameId}>Name</label>}
				desc={
					isT1Session()
						? 'What Ikenga calls you here. Other people see your username.'
						: 'What Ikenga calls you. There’s no account to sign in to here.'
				}
			>
				<input
					id={nameId}
					type="text"
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					onBlur={commit}
					onKeyDown={(e) => {
						if (e.key === 'Enter') {
							e.preventDefault();
							commit();
						} else if (e.key === 'Escape') {
							e.preventDefault();
							setDraft(userName);
						}
					}}
					placeholder={osUser ?? 'Your name'}
					className={cn(FIELD, 'sm:w-60')}
				/>
			</SettingsRow>
			<SettingsRow
				label={isBrowserHost() ? 'The computer Ikenga runs on' : 'This computer'}
				desc={
					osUser || status?.host ? (
						<>
							{osUser && <span className="font-mono">{osUser}</span>}
							{status?.host && (
								<>
									{osUser && ' on '}
									<span className="font-mono">{status.host}</span>
								</>
							)}
							{status?.os && `, ${status.os}`}
						</>
					) : (
						'Ikenga couldn’t read its name.'
					)
				}
			/>
		</SettingsCard>
	);
}
