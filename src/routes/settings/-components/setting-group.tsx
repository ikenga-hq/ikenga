import type { ReactNode } from 'react';

import { SettingsCard } from '@/shell/settings/section';

interface SettingGroupProps {
	title: string;
	children: ReactNode;
	className?: string;
	anchor?: string;
	aside?: ReactNode;
}

/** The older name for a settings card. */
export function SettingGroup(props: SettingGroupProps) {
	return <SettingsCard {...props} />;
}
