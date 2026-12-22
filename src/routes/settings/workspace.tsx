import { Link, createFileRoute, useNavigate } from '@tanstack/react-router';
import { ArrowRight, Sparkles } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { writeSettingsField } from '@/lib/settings/client';
import { isDailyAddressEnabled } from '@/lib/settings/daily-address';
import { CONVERSATIONS_FIELD, setConversationsEnabled } from '@/shell/conversations/store';
import { runConsecrationAgain } from '@/shell/onboarding/run-again';
import { SettingsFieldRow, useSettingsSection } from '@/shell/settings/field';

import { ActivityBarSectionBody } from './-components/activity-bar-body';
import { ArtifactGridSectionBody } from './-components/artifact-grid-body';

/** WP-39 / D-04: `workspace.dailyAddress` — personal-only, default on. */
function DailyAddressSectionBody() {
	const { result, refresh } = useSettingsSection();
	const enabled = isDailyAddressEnabled(result?.effective);

	async function setEnabled(value: boolean) {
		await writeSettingsField({ scope: 'personal', field: 'workspace.dailyAddress', value });
		refresh();
	}

	return (
		<section className="overflow-hidden rounded-lg border border-[var(--border-soft)] bg-card">
			<header className="border-b border-[var(--border-soft)] bg-[var(--bg-sunken)] px-4 py-2.5">
				<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
					Daily address
				</h3>
			</header>
			<SettingsFieldRow
				field="workspace.dailyAddress"
				label="Show the daily address"
				desc="The day-start summary at the top of the Project dashboard: recent runs, what is waiting on you, updates and todos. Personal setting."
			>
				<Switch
					aria-label="Show the daily address"
					checked={enabled}
					onCheckedChange={(v) => void setEnabled(v)}
				/>
			</SettingsFieldRow>
		</section>
	);
}

/** `workspace.conversations`: personal-only, default off (docs/chat/spec.md §11). */
function ConversationsSectionBody() {
	const { result, refresh } = useSettingsSection();
	const saved = result?.effective?.workspace?.conversations === true;
	const [error, setError] = useState<string | null>(null);

	async function setEnabled(value: boolean) {
		setError(null);
		try {
			await writeSettingsField({ scope: 'personal', field: CONVERSATIONS_FIELD, value });
			setConversationsEnabled(value);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		refresh();
	}

	return (
		<section className="overflow-hidden rounded-lg border border-[var(--border-soft)] bg-card">
			<header className="border-b border-[var(--border-soft)] bg-[var(--bg-sunken)] px-4 py-2.5">
				<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
					Conversations
				</h3>
			</header>
			<SettingsFieldRow
				field={CONVERSATIONS_FIELD}
				label="Talk to Claude in a conversation"
				desc="Read and answer Claude in a conversation instead of a terminal, here and on your phone. Claude keeps working when you close it. Turning this off hides your conversations and deletes nothing. Personal setting."
			>
				<Switch
					aria-label="Talk to Claude in a conversation"
					checked={saved}
					onCheckedChange={(v) => void setEnabled(v)}
				/>
			</SettingsFieldRow>
			{error && (
				<p role="alert" className="px-4 pb-3 text-xs text-destructive">
					Couldn't save this: {error}
				</p>
			)}
		</section>
	);
}

function WorkspacePage() {
	const navigate = useNavigate();

	return (
		<div className="mx-auto w-full max-w-[720px] space-y-6 px-6 py-6">
			<header className="space-y-1">
				<h2
					className="text-2xl font-semibold tracking-tight"
					style={{ fontFamily: 'var(--font-display)' }}
				>
					Workspace
				</h2>
				<p className="max-w-prose text-sm leading-relaxed text-muted-foreground">
					Rail pins, artifact grid behaviour, conversations, the daily address, and the consecration wizard.
				</p>
			</header>

			<section className="overflow-hidden rounded-lg border border-[var(--border-soft)] bg-card">
				<header className="border-b border-[var(--border-soft)] bg-[var(--bg-sunken)] px-4 py-2.5">
					<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
						Activity bar pins
					</h3>
				</header>
				<ActivityBarSectionBody />
			</section>

			<ArtifactGridSectionBody />

			<ConversationsSectionBody />

			<DailyAddressSectionBody />

			<section className="overflow-hidden rounded-lg border border-[var(--border-soft)] bg-card">
				<header className="border-b border-[var(--border-soft)] bg-[var(--bg-sunken)] px-4 py-2.5">
					<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
						Consecration
					</h3>
				</header>
				<div className="flex items-center justify-between gap-4 px-4 py-3">
					<div className="min-w-0">
						<div className="text-sm font-medium text-foreground">Run consecration again</div>
						<div className="text-xs leading-relaxed text-muted-foreground">
							Re-opens the first-run wizard. Existing settings stay put.
						</div>
					</div>
					<Button variant="outline" size="sm" onClick={() => void runConsecrationAgain(() => void navigate({ to: '/onboarding' }))}>
						<Sparkles className="mr-1 h-3.5 w-3.5" />
						Run again
					</Button>
				</div>
			</section>

			{/* D-06 link-out (WP-57): Actions, menus and keys live in their own
			    pane-hosted surface, not a Workspace field. */}
			<Link
				to="/settings/actions/$tab"
				params={{ tab: 'actions' }}
				className="flex items-center justify-between rounded-lg border border-[var(--border-soft)] bg-card px-4 py-3 text-sm text-foreground transition-colors hover:bg-accent/40"
			>
				<span>Actions, menus and keys</span>
				<ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
			</Link>
		</div>
	);
}

export const Route = createFileRoute('/settings/workspace')({
	component: WorkspacePage,
});
