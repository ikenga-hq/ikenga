// "Never asks" and "Always refused": Claude Code's own rules, from the
// settings files it reads. Each rule says which file it is in, because that
// decides who it reaches; changing one shared through the repo asks first.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useShellStore } from '@/lib/shell/shell-store';
import {
	claudePermissionRuleEdit,
	claudePermissionRulesRead,
	type PermissionRuleFile,
	type PermissionRuleFileView,
	type PermissionRuleList,
	type PermissionRulesView,
} from '@/lib/tauri-cmd';
import { usePaneStore } from '@/lib/panes/pane-store';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import {
	errorText,
	SELECT,
	SettingsCard,
	SettingsEmpty,
	SettingsFailed,
	SettingsLoading,
	SettingsRow,
} from './section';

const WHERE: Readonly<Record<PermissionRuleFile, string>> = {
	user: 'Only you, in every project',
	shared: 'Shared in the repo',
	local: 'Only you, in this project',
};

const TEXT: Readonly<
	Record<PermissionRuleList, { title: string; anchor: string; desc: string; none: string }>
> = {
	allow: {
		title: 'Never asks',
		anchor: 'never-asks',
		desc: 'Claude Code does these without asking.',
		none: 'Claude Code asks about everything it isn’t already free to do.',
	},
	deny: {
		title: 'Always refused',
		anchor: 'always-refused',
		desc: 'Claude Code never does these, even when a rule above allows it.',
		none: 'Nothing is ruled out. Claude Code asks instead.',
	},
};

/** What a rule lets an agent do, in words, for the rules with a plain reading. */
export function ruleMeans(rule: string): string | null {
	const [, tool = '', spec] = rule.match(/^([^(]+)(?:\((.*)\))?$/s) ?? [];
	const mcp = tool.match(/^mcp__(.+?)(?:__(.+))?$/);
	if (mcp) {
		return mcp[2] && mcp[2] !== '*'
			? `Uses ${mcp[2]} from ${mcp[1]}`
			: `Uses anything from ${mcp[1]}`;
	}
	const on = (all: string, some: (what: string) => string) => (spec ? some(spec) : all);
	switch (tool) {
		case 'Bash':
			return on('Runs any command', (c) => {
				const start = c.replace(/(:|\s)\*$/, '');
				return start === c ? 'Runs exactly this command' : `Runs commands that start with ${start}`;
			});
		case 'Read':
			return on('Reads any file', (p) => `Reads ${p}`);
		case 'Edit':
		case 'Write':
			return on('Changes any file', (p) => `Changes ${p}`);
		case 'WebFetch':
			return on('Opens any web page', (d) => `Opens pages on ${d.replace(/^domain:/, '')}`);
		case 'WebSearch':
			return 'Searches the web';
		default:
			return null;
	}
}

const KEY = ['settings', 'permissions', 'rules'] as const;

export function PermissionRules() {
	const projectId = useShellStore((s) => s.activeProject?.id ?? null);
	const projectName = useShellStore(
		(s) => s.projects.find((p) => p.id === projectId)?.display_name ?? null
	);
	const qc = useQueryClient();
	const queryKey = [...KEY, projectId];
	const rules = useQuery({
		queryKey,
		queryFn: () => claudePermissionRulesRead(projectId),
		retry: false,
	});
	const setRules = (view: PermissionRulesView) => qc.setQueryData(queryKey, view);

	if (!rules.data) {
		return (
			<SettingsCard title="What Claude Code may do" anchor="never-asks">
				{rules.isError ? (
					<SettingsFailed
						what="Couldn’t read Claude Code’s rules"
						why={errorText(rules.error)}
						onRetry={() => void rules.refetch()}
					/>
				) : (
					<SettingsLoading label="Reading Claude Code’s rules…" />
				)}
			</SettingsCard>
		);
	}
	const broken = rules.data.files.filter((f) => f.problem);
	return (
		<>
			{broken.length > 0 && (
				<SettingsCard title="Some rules can’t be read">
					{broken.map((f) => (
						<BrokenFile key={f.file} file={f} onRetry={() => void rules.refetch()} />
					))}
				</SettingsCard>
			)}
			{(['allow', 'deny'] as const).map((list) => (
				<RuleSection
					key={list}
					list={list}
					view={rules.data}
					projectId={projectId}
					projectName={projectName}
					onChanged={setRules}
				/>
			))}
		</>
	);
}

function BrokenFile({ file, onRetry }: { file: PermissionRuleFileView; onRetry: () => void }) {
	const at = file.problem?.line ? `Line ${file.problem.line}: ` : '';
	return (
		<SettingsRow
			label={WHERE[file.file]}
			desc={
				<span role="alert">
					<span className="block font-mono">{file.path}</span>
					{at}
					{file.problem?.message}. Its rules aren’t listed, and Ikenga won’t change the file until
					it’s fixed.
				</span>
			}
		>
			<div className="flex gap-2">
				<Button variant="ghost" size="sm" onClick={onRetry}>
					Check again
				</Button>
				<Button
					variant="outline"
					size="sm"
					onClick={() => {
						const panes = usePaneStore.getState();
						panes.addTab(panes.focusedId, {
							kind: 'artifact',
							path: file.path,
							...(file.problem?.line ? { line: file.problem.line } : {}),
						});
					}}
				>
					{file.problem?.line ? `Open file at line ${file.problem.line}` : 'Open file'}
				</Button>
			</div>
		</SettingsRow>
	);
}

function RuleSection({
	list,
	view,
	projectId,
	projectName,
	onChanged,
}: {
	list: PermissionRuleList;
	view: PermissionRulesView;
	projectId: string | null;
	projectName: string | null;
	onChanged: (view: PermissionRulesView) => void;
}) {
	const text = TEXT[list];
	const [adding, setAdding] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const rows = view.files.flatMap((f) => [...new Set(f[list])].map((rule) => ({ file: f, rule })));
	const writable = view.files.filter((f) => !f.problem);

	/** Everyone with the repo gets a change to its file, so that asks first. */
	async function sharedOk(file: PermissionRuleFileView, op: 'add' | 'remove', rule: string) {
		if (file.file !== 'shared') return true;
		return confirmDialog(
			`${rule}\n\nThis changes ${file.path}, which is shared through the repo. Everyone who works in ${projectName ?? 'this project'} gets it once you commit it.`,
			{
				title: op === 'add' ? 'Add a rule for everyone?' : 'Remove this rule for everyone?',
				kind: 'warning',
				okLabel: op === 'add' ? 'Add it' : 'Remove it',
			}
		);
	}

	async function edit(file: PermissionRuleFileView, op: 'add' | 'remove', rule: string) {
		setError(null);
		if (!(await sharedOk(file, op, rule))) return false;
		setBusy(`${file.file}:${rule}`);
		try {
			onChanged(await claudePermissionRuleEdit({ projectId, file: file.file, list, op, rule }));
			return true;
		} catch (e) {
			setError(errorText(e));
			return false;
		} finally {
			setBusy(null);
		}
	}

	return (
		<SettingsCard
			title={text.title}
			anchor={text.anchor}
			desc={text.desc}
			aside={
				!adding &&
				writable.length > 0 && (
					<Button variant="outline" size="sm" onClick={() => setAdding(true)}>
						Add a rule
						<span className="sr-only"> to {text.title}</span>
					</Button>
				)
			}
		>
			{adding && (
				<AddRule
					list={list}
					files={writable}
					onCancel={() => setAdding(false)}
					onAdd={async (file, rule) => {
						if (await edit(file, 'add', rule)) setAdding(false);
					}}
				/>
			)}
			{error && (
				<p role="alert" className="m-0 px-4 py-2 text-xs text-[var(--danger-text)]">
					{error}
				</p>
			)}
			{rows.length === 0 && !adding && writable.length === view.files.length && (
				<SettingsEmpty title="No rules">{text.none}</SettingsEmpty>
			)}
			{rows.length === 0 && !adding && writable.length < view.files.length && (
				<SettingsEmpty title="None in the files that can be read" />
			)}
			{rows.map(({ file, rule }) => (
				<SettingsRow
					key={`${file.file}:${rule}`}
					label={<span className="font-mono">{rule}</span>}
					desc={
						<>
							{ruleMeans(rule) && <>{ruleMeans(rule)} · </>}
							<span title={file.path}>{WHERE[file.file]}</span>
						</>
					}
				>
					<Button
						variant="ghost"
						size="sm"
						disabled={busy !== null}
						onClick={() => void edit(file, 'remove', rule)}
					>
						{file.file === 'shared' ? 'Remove…' : 'Remove'}
						<span className="sr-only">
							{' '}
							{rule}, {WHERE[file.file]}
						</span>
					</Button>
				</SettingsRow>
			))}
		</SettingsCard>
	);
}

function AddRule({
	list,
	files,
	onAdd,
	onCancel,
}: {
	list: PermissionRuleList;
	files: PermissionRuleFileView[];
	onAdd: (file: PermissionRuleFileView, rule: string) => Promise<void>;
	onCancel: () => void;
}) {
	const id = useId();
	const [rule, setRule] = useState('');
	// The narrowest reach there is: this project, only you.
	const [where, setWhere] = useState<PermissionRuleFile>(
		files.some((f) => f.file === 'local') ? 'local' : (files[0]?.file ?? 'user')
	);
	const [busy, setBusy] = useState(false);
	const file = files.find((f) => f.file === where);
	const means = ruleMeans(rule.trim());

	async function submit(e: FormEvent) {
		e.preventDefault();
		if (!file || !rule.trim() || busy) return;
		setBusy(true);
		await onAdd(file, rule.trim());
		setBusy(false);
	}

	return (
		<form className="flex flex-col gap-3 px-4 py-3" onSubmit={(e) => void submit(e)}>
			<div className="flex flex-wrap items-end gap-3">
				<div className="min-w-0 flex-1 basis-64 space-y-1">
					<label htmlFor={`${id}-rule`} className="text-xs text-muted-foreground">
						Rule
					</label>
					<Input
						id={`${id}-rule`}
						autoFocus
						value={rule}
						onChange={(e) => setRule(e.target.value)}
						onKeyDown={(e) => {
							if (e.key !== 'Escape') return;
							e.stopPropagation();
							onCancel();
						}}
						placeholder={list === 'allow' ? 'Bash(bun test:*)' : 'Read(.env*)'}
						spellCheck={false}
						autoComplete="off"
						aria-describedby={`${id}-means`}
						className="font-mono text-[13px] md:text-[13px]"
					/>
				</div>
				<div className="space-y-1">
					<label htmlFor={`${id}-where`} className="block text-xs text-muted-foreground">
						Who it’s for
					</label>
					<select
						id={`${id}-where`}
						className={SELECT}
						value={where}
						onChange={(e) => setWhere(e.target.value as PermissionRuleFile)}
					>
						{files.map((f) => (
							<option key={f.file} value={f.file}>
								{WHERE[f.file]}
							</option>
						))}
					</select>
				</div>
			</div>
			<p id={`${id}-means`} className="m-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
				{means ?? 'A tool, or a tool with what it applies to in brackets.'}
				{file && <span className="block font-mono">{file.path}</span>}
			</p>
			<div className="flex justify-end gap-2">
				<Button type="button" variant="ghost" size="sm" onClick={onCancel}>
					Cancel
				</Button>
				<Button type="submit" size="sm" disabled={busy || !rule.trim()}>
					{where === 'shared' ? 'Add rule…' : 'Add rule'}
				</Button>
			</div>
		</form>
	);
}
