// "How Claude Code starts": the model, the effort and the mode of what is started from now
// on (`@/lib/settings/claude-start`). Shown to the person whose settings they are.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ShieldOff } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from '@/components/ui/dialog';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { modelName } from '@/conversation/engine-models';
import { MODES, NOT_FROM_HERE } from '@/conversation/modes';
import { accessStatus } from '@/lib/access/client';
import { defaultModelForRole, findModel, MODEL_CATALOG } from '@/lib/model-catalog';
import { personOnly } from '@/lib/person-only';
import {
	CLAUDE_EFFORTS,
	CLAUDE_MODES,
	CLAUDE_SKIP,
	type ClaudeStart,
	hostMode,
} from '@/lib/settings/claude-start';
import { writeSettingsField } from '@/lib/settings/client';
import type { SettingsWriteOptions } from '@/lib/settings/types';
import { currentShare } from '@/lib/transport';
import { errorText, SELECT, SettingsCard, SettingsRow } from '@/shell/settings/section';
import { useClaudeStart } from '@/terminal/claude-asks';

/** Beside the modes of Claude's own: what its settings files say. */
const AS_CLAUDE = 'as-claude';

const EFFORTS: Record<(typeof CLAUDE_EFFORTS)[number], string> = {
	low: 'Low',
	medium: 'Medium',
	high: 'High',
	xhigh: 'Extra high',
	max: 'Max',
};

interface Option {
	value: string;
	label: string;
	detail: string;
	/** Why it can't be chosen here. */
	blocked?: string | null;
}

const ofMode = (mode: string): Option => ({ value: mode, ...MODES[hostMode(mode)] });
const modes = CLAUDE_MODES.map(ofMode);

/** A menu and not a `select`: a script can't press the ones that ask less. */
function ModeMenu({
	label,
	value,
	options,
	disabled,
	onChange,
}: {
	label: string;
	value: string;
	options: Option[];
	disabled: boolean;
	onChange: (value: string) => void;
}) {
	const now = options.find((o) => o.value === value);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild disabled={disabled}>
				<Button
					variant="outline"
					size="sm"
					aria-label={`${label}: ${now?.label}`}
					className={value === CLAUDE_SKIP ? 'text-[var(--danger-text)]' : undefined}
				>
					{value === CLAUDE_SKIP && <ShieldOff aria-hidden="true" />}
					{now?.label}
					<ChevronDown aria-hidden="true" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-80 max-w-[calc(100vw-2rem)]">
				<DropdownMenuRadioGroup
					value={value}
					onValueChange={(v) => {
						if (v !== value && !options.find((o) => o.value === v)?.blocked) onChange(v);
					}}
				>
					{options.map((o) => (
						// Not `disabled`: the keyboard would skip it, and its reason.
						<DropdownMenuRadioItem
							key={o.value}
							value={o.value}
							aria-disabled={o.blocked ? true : undefined}
							onSelect={(e) => o.blocked && e.preventDefault()}
							{...personOnly}
						>
							<span className="flex flex-col">
								{o.label}
								<small className="text-xs text-muted-foreground">{o.blocked ?? o.detail}</small>
							</span>
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** What skipping everything means where it is about to be set. */
const SURE = {
	conversations: {
		title: 'Skip all permissions in new conversations?',
		where: 'in every conversation you start from now on',
		more: 'You see it before you press Start, and can choose another mode there. A conversation started from a linked phone, or by an agent, doesn’t follow this and asks first. After Ikenga restarts, one that is open asks first too.',
	},
	terminals: {
		title: 'Skip all permissions in Claude terminals?',
		where: 'in every Claude terminal started from now on, by you, from your phone or by an agent',
		more: 'A terminal that skips them has a small shield beside its name.',
	},
} as const;

export function ClaudeStartCard() {
	const setting = useClaudeStart();
	const shared = currentShare() !== null;
	const access = useQuery({
		queryKey: ['access', 'status', 'claude-start'],
		queryFn: accessStatus,
		enabled: !shared,
		retry: false,
	});
	const queryClient = useQueryClient();
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState<{ row: string; why: string } | null>(null);
	const [sure, setSure] = useState<keyof typeof SURE | null>(null);
	if (shared) return null;

	/** In this order: it stops at the first that isn't saved. */
	async function save(row: string, ...fields: Pick<SettingsWriteOptions, 'field' | 'value'>[]) {
		setSaving(true);
		setFailed(null);
		try {
			for (const f of fields) {
				await writeSettingsField({ scope: 'personal', ...f } as SettingsWriteOptions);
			}
		} catch (e) {
			setFailed({ row, why: errorText(e) });
		}
		await queryClient.invalidateQueries({ queryKey: ['settings', 'file'] });
		setSaving(false);
	}
	const saveConversations = (mode: string) =>
		save('conversations', { field: 'engines.claudeConversationMode', value: mode as never });
	// The mode first: were the second to fail, it would still be the more careful one.
	const saveTerminals = (mode: string) =>
		mode === CLAUDE_SKIP
			? save('terminals', { field: 'engines.claudeTerminalsAsk', value: false })
			: save(
					'terminals',
					{
						field: 'engines.claudeTerminalMode',
						value: (mode === AS_CLAUDE ? null : mode) as never,
					},
					{ field: 'engines.claudeTerminalsAsk', value: true }
				);

	const row = (
		id: string,
		field: string,
		label: string,
		desc: (now: ClaudeStart) => ReactNode,
		control: (now: ClaudeStart) => ReactNode
	) => (
		<SettingsRow
			anchor={field}
			label={label}
			desc={
				<>
					{setting.data && desc(setting.data)}
					{failed?.row === id && (
						<span role="alert" className="block text-[var(--danger-text)]">
							Couldn’t save that: {failed.why}
						</span>
					)}
				</>
			}
		>
			{setting.data && control(setting.data)}
		</SettingsRow>
	);

	const skip = ofMode(CLAUDE_SKIP);
	const asClaude: Option = {
		value: AS_CLAUDE,
		label: 'As Claude is set up',
		detail: 'Goes by the mode in Claude Code’s own settings.',
	};
	const linked = access.data?.credential.via === 'device';
	const terminalMode = (s: ClaudeStart) =>
		s.terminalsAsk ? (s.terminalMode ?? AS_CLAUDE) : CLAUDE_SKIP;
	const about = sure && SURE[sure];

	return (
		<SettingsCard
			title="How Claude Code starts"
			desc="For conversations and Claude terminals you start from now on, in every project. Running ones stay as they are, and you can still choose differently for one conversation."
		>
			{setting.isError ? (
				<div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
					<span role="alert" className="text-xs text-[var(--danger-text)]">
						Couldn’t read these settings. Until they can be read, Claude asks first.
					</span>
					<Button size="sm" variant="outline" onClick={() => void setting.refetch()}>
						Try again
					</Button>
				</div>
			) : (
				<>
					{row(
						'model',
						'engines.claudeModel',
						'Model',
						() => 'Used where you don’t choose one.',
						(now) => (
							<select
								aria-label="Model"
								className={SELECT}
								disabled={saving}
								value={now.model ?? ''}
								onChange={(e) => {
									const known = findModel(e.target.value);
									void save('model', {
										field: 'engines.claudeModel',
										// By its short name, so a newer one of the same kind takes over.
										value: known?.alias ?? (e.target.value || null),
									});
								}}
							>
								<option value="">
									Ikenga’s choice ({modelName(defaultModelForRole('chi'))})
								</option>
								{now.model && !findModel(now.model) && (
									<option value={now.model}>{now.model}</option>
								)}
								{MODEL_CATALOG.models.map((m) => (
									<option key={m.id} value={m.id}>
										{modelName(m.id)}
									</option>
								))}
							</select>
						)
					)}
					{row(
						'effort',
						'engines.claudeEffort',
						'Effort',
						() => 'How long Claude thinks. More takes longer and costs more.',
						(now) => (
							<select
								aria-label="Effort"
								className={SELECT}
								disabled={saving}
								value={now.effort ?? ''}
								onChange={(e) =>
									void save('effort', {
										field: 'engines.claudeEffort',
										value: (e.target.value || null) as never,
									})
								}
							>
								<option value="">The model’s own</option>
								{CLAUDE_EFFORTS.map((e) => (
									<option key={e} value={e}>
										{EFFORTS[e]}
									</option>
								))}
							</select>
						)
					)}
					{row(
						'conversations',
						'engines.claudeConversationMode',
						'New conversations',
						(now) => ofMode(now.conversationMode).detail,
						(now) => (
							<ModeMenu
								label="New conversations"
								value={now.conversationMode}
								options={[...modes, { ...skip, blocked: linked ? NOT_FROM_HERE : null }]}
								disabled={saving}
								onChange={(m) =>
									m === CLAUDE_SKIP ? setSure('conversations') : void saveConversations(m)
								}
							/>
						)
					)}
					{row(
						'terminals',
						'engines.claudeTerminalsAsk',
						'Claude terminals',
						(now) =>
							[asClaude, ...modes, skip].find((o) => o.value === terminalMode(now))?.detail,
						(now) => (
							<ModeMenu
								label="Claude terminals"
								value={terminalMode(now)}
								options={[asClaude, ...modes, skip]}
								disabled={saving}
								onChange={(m) => (m === CLAUDE_SKIP ? setSure('terminals') : void saveTerminals(m))}
							/>
						)
					)}
				</>
			)}
			<Dialog open={sure !== null} onOpenChange={(open) => !open && setSure(null)}>
				<DialogContent className="sm:max-w-md" showCloseButton={false}>
					<DialogTitle>{about?.title}</DialogTitle>
					<DialogDescription className="text-foreground">
						Claude will run every command and edit every file without asking, {about?.where}. That
						includes deleting files, pushing code and sending data to the internet, also when
						something it reads tells it to.
					</DialogDescription>
					<p className="m-0 text-sm text-muted-foreground">
						What your own rules forbid stays forbidden. {about?.more}
					</p>
					<DialogFooter>
						<Button variant="outline" onClick={() => setSure(null)}>
							Keep asking
						</Button>
						<Button
							variant="destructive"
							{...personOnly}
							onClick={() => {
								setSure(null);
								void (sure === 'terminals'
									? saveTerminals(CLAUDE_SKIP)
									: saveConversations(CLAUDE_SKIP));
							}}
						>
							Skip all permissions
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</SettingsCard>
	);
}
