import { Check, Copy, Ellipsis, FileText, RotateCcw } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { Button } from '@/components/ui/button';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { copyText } from '@/lib/clipboard';
import { openSettingsFile, writeSettingsField } from '@/lib/settings/client';
import type { SettingsWriteOptions } from '@/lib/settings/types';
import { PERSONAL_ONLY_FIELDS } from '@/lib/settings/types';
import { useOpenFile } from '@/lib/settings/use-open-file';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { useSettingsSection } from '@/shell/settings/field';
import {
	type SettingsScopeId,
	type SettingsSectionId,
	settingsIykeLine,
	settingsSection,
} from '@/shell/settings/nav';
import { SettingsScopeSwitch } from '@/shell/settings/scope-switch';
import { errorText } from '@/shell/settings/section';

const PERSONAL_ONLY_FIELD_SET = new Set<string>(PERSONAL_ONLY_FIELDS);
/** Its row is a button that starts a wizard; resetting the page mustn't. */
const NOT_RESET = new Set<string>(['workspace.onboarding']);

export function settingsPathLabel(scope: SettingsScopeId, projectRoot: string | null): string {
	if (scope === 'personal') return '~/.ikenga/settings.json';
	const base =
		projectRoot
			?.replace(/[/\\]+$/, '')
			.split(/[\\/]/)
			.pop() ?? 'project';
	return `${base}/.ikenga/settings.json`;
}

const ACTION_SLOT = 'data-page-action-slot';

/** The page's one main button, shown beside its name. `near` is anything on the
 *  page: two panes can each show Settings, so the slot is found from there. */
export function PageAction({
	near,
	children,
}: {
	near: React.RefObject<HTMLElement | null>;
	children: ReactNode;
}) {
	const [slot, setSlot] = useState<Element | null>(null);
	useEffect(() => {
		setSlot(near.current?.closest('.settings-page')?.querySelector(`[${ACTION_SLOT}]`) ?? null);
	}, [near]);
	return slot ? createPortal(children, slot) : <div className="flex justify-end">{children}</div>;
}

/** The page's name and what it's for. The scope switch and the menu are there
 *  only on pages that keep something in the settings file. */
export function SettingsSectionHeader({ sectionId }: { sectionId: SettingsSectionId }) {
	const { scope, setScope, projectId, projectRoot, projectAvailable, overrides, refresh } =
		useSettingsSection();
	const section = settingsSection(sectionId);
	const pathLabel = settingsPathLabel(scope, projectRoot);
	const iykeLine = settingsIykeLine(sectionId, scope);
	const [copied, setCopied] = useState(false);
	const [resetError, setResetError] = useState<string | null>(null);
	const openFile = useOpenFile();
	const stored = section.fields.flatMap((meta) =>
		meta.field && !NOT_RESET.has(meta.field) ? [meta.field] : []
	);
	const inFile = stored.length > 0;
	const perProject = stored.some((field) => !PERSONAL_ONLY_FIELD_SET.has(field));
	const changed = scope === 'project' ? stored.filter((f) => overrides.has(f)).length : 0;
	const problem = openFile.error ?? resetError;

	async function handleCopy() {
		if (!(await copyText(iykeLine))) return;
		setCopied(true);
		setTimeout(() => setCopied(false), 1200);
	}

	async function handleReset() {
		const ok = await confirmDialog(
			`Put every setting on ${section.label} back to how it started? This rewrites ${pathLabel}. Other pages aren't touched.`,
			{ title: 'Reset this page', kind: 'warning', okLabel: 'Reset' }
		);
		if (!ok) return;
		setResetError(null);
		try {
			for (const field of stored) {
				if (scope === 'project' && (!projectId || !overrides.has(field))) continue;
				// `value` is ignored when `remove` is true (see field.tsx).
				await writeSettingsField({
					scope,
					field,
					value: null,
					remove: true,
					...(scope === 'project' ? { projectId } : {}),
				} as SettingsWriteOptions);
			}
		} catch (e) {
			setResetError(errorText(e));
		}
		refresh();
	}

	return (
		<header className="px-6 pt-6 pb-4">
			<div className="flex flex-wrap items-start gap-x-4 gap-y-3">
				<div className="min-w-0 flex-1 basis-72">
					<h1
						className="text-2xl font-semibold tracking-tight text-foreground"
						style={{ fontFamily: 'var(--font-display)' }}
					>
						{section.label}
					</h1>
					<p className="m-0 max-w-[72ch] pt-1 text-[13px] leading-relaxed text-muted-foreground">
						{section.description}
					</p>
				</div>
				<div {...{ [ACTION_SLOT]: '' }} className="d05-focus shrink-0 empty:hidden" />
				{inFile && (
					<div className="flex shrink-0 items-center gap-2">
						{changed > 0 && (
							<span className="text-xs text-muted-foreground">
								{changed} different in this project
							</span>
						)}
						{perProject && (
							<SettingsScopeSwitch
								scope={scope}
								onScopeChange={setScope}
								projectAvailable={projectAvailable}
							/>
						)}
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Page menu">
									<Ellipsis className="h-4 w-4" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="w-72">
								{openFile.available && (
									<DropdownMenuItem
										onSelect={() => void openFile.run(() => openSettingsFile(scope, projectId))}
									>
										<FileText className="mr-2 h-3.5 w-3.5" />
										<div className="flex min-w-0 flex-col">
											<span>Open settings file</span>
											<span className="truncate font-mono text-xs text-muted-foreground">
												{pathLabel}
											</span>
										</div>
									</DropdownMenuItem>
								)}
								<DropdownMenuItem
									onSelect={(e) => {
										e.preventDefault();
										void handleCopy();
									}}
								>
									{copied ? (
										<Check className="mr-2 h-3.5 w-3.5 text-[var(--live-mark)]" />
									) : (
										<Copy className="mr-2 h-3.5 w-3.5" />
									)}
									<div className="flex min-w-0 flex-col">
										<span>{copied ? 'Copied' : 'Copy as an iyke command'}</span>
										<span className="truncate font-mono text-xs text-muted-foreground">
											{iykeLine}
										</span>
									</div>
								</DropdownMenuItem>
								<DropdownMenuSeparator />
								<DropdownMenuItem variant="destructive" onSelect={() => void handleReset()}>
									<RotateCcw className="mr-2 h-3.5 w-3.5" />
									Reset this page
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				)}
			</div>
			{problem && (
				<p role="alert" className="m-0 pt-2 text-xs text-[var(--danger-text)]">
					{problem}
				</p>
			)}
		</header>
	);
}
