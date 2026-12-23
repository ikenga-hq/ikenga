// Settings › Storage and backup.

import { createFileRoute, Link } from '@tanstack/react-router';

import { SettingsBody, SettingsCard } from '@/shell/settings/section';
import { BackupSectionBody } from './-components/backup-body';
import { ClearDataSectionBody } from './-components/clear-data';
import { DataHealthSection } from './-components/data-health';
import { FsAllowlistSectionBody } from './-components/fs-allowlist';
import { ScreenshotDirSectionBody } from './-components/screenshot-dir';

function StoragePage() {
	return (
		<SettingsBody>
			<BackupSectionBody />
			<DataHealthSection />
			<SettingsCard
				title="Folders you can open"
				anchor="folders"
				desc={
					<>
						A project’s own folders are set in{' '}
						<Link to="/settings/projects" className="text-foreground underline underline-offset-2">
							Projects
						</Link>
						.
					</>
				}
			>
				<FsAllowlistSectionBody />
			</SettingsCard>
			<SettingsCard title="Screenshots" anchor="storage.screenshotDirectory">
				<ScreenshotDirSectionBody />
			</SettingsCard>
			<SettingsCard title="Start over">
				<ClearDataSectionBody />
			</SettingsCard>
		</SettingsBody>
	);
}

export const Route = createFileRoute('/settings/storage')({
	component: StoragePage,
});
