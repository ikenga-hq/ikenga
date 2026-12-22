// Settings › Permissions: where requests are answered, what never asks, what
// is always refused, and your last answers.

import { createFileRoute } from '@tanstack/react-router';

import { RoutingPolicy } from '@/shell/people/routing-policy';
import { AnswerFromIkenga } from '@/shell/settings/answer-from-ikenga';
import { PermissionRules } from '@/shell/settings/permission-rules';
import { RecentAnswers } from '@/shell/settings/recent-answers';
import { SettingsBody, SettingsCard, SettingsRow } from '@/shell/settings/section';

function PermissionsPage() {
	return (
		<SettingsBody>
			<SettingsCard title="When an agent asks">
				<AnswerFromIkenga />
				<SettingsRow
					anchor="who-may-answer"
					label="Who may answer"
					desc="Any paired device includes your phone."
				>
					<RoutingPolicy />
				</SettingsRow>
			</SettingsCard>
			<PermissionRules />
			<RecentAnswers />
		</SettingsBody>
	);
}

export const Route = createFileRoute('/settings/permissions')({
	component: PermissionsPage,
});
