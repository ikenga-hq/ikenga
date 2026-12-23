// Settings › People › Roles: what each role may do in this project, and who
// answers sensitive requests (G-ACCESS §4.1, §5.2).
//
// The owner may do everything, and secrets can't be given to anyone else. The
// owner, signed in with a password or on a device with full control, turns the
// rest on or off; the server decides and answers with the new table. When the
// table can't be read, the usual one isn't shown in its place: this project
// may have changed it. On one computer the roles are only an example.

import { useState } from 'react';

import { Switch } from '@/components/ui/switch';
import { cn } from '@/components/ui/utils';
import { CAPS, type Cap, ROLE_DEFAULT_CAPS, ROLES, type Role } from '@/lib/access/caps.gen';
import {
	accessPolicyGet,
	accessPolicySetCell,
	accessPolicySetOwnerApproval,
	parseAccessError,
} from '@/lib/access/client';
import { CAP_WORDS, ROLE_NAMES } from '@/lib/access/words';
import { currentShare } from '@/lib/transport';
import { SettingsBody, SettingsCard, SettingsRow } from '@/shell/settings/section';

import { D05_FOCUS } from './focus';
import { PeopleTabs } from './frame';
import { filesTrust, useAccessStatus, useTabProject } from './members-model';
import {
	CELL,
	CELL_QUIET,
	FIELD_ERROR,
	ListLoading,
	LoadFailed,
	Note,
	notDone,
	ROW,
	Table,
} from './parts';
import { type Loaded, useLoaded } from './use-loaded';

export type Cell = 'allowed' | 'withheld' | 'never';
export type Matrix = Record<Role, Record<Cap, Cell>>;

interface Policy {
	matrix: Matrix;
	ownerApprovalRequired: boolean;
}

/** §4.1's usual table, for one computer, where no project has its own. */
export function defaultMatrix(): Matrix {
	const out = {} as Matrix;
	for (const role of ROLES) {
		const row = {} as Record<Cap, Cell>;
		for (const cap of CAPS) {
			row[cap] =
				role !== 'owner' && cap === 'secrets'
					? 'never'
					: ROLE_DEFAULT_CAPS[role].includes(cap)
						? 'allowed'
						: 'withheld';
		}
		out[role] = row;
	}
	return out;
}

/** Never the owner's, never secrets. */
export function cellEditable(role: Role, cap: Cap): boolean {
	return role !== 'owner' && cap !== 'secrets';
}

export function PoliciesTab() {
	const { status, tier, loaded, read } = useAccessStatus();
	const { projectId, projectName } = useTabProject();
	const share = currentShare();
	const policy = useLoaded<Policy>(loaded && tier === 't1' ? projectId : null, () =>
		accessPolicyGet(projectId)
	);
	const canEdit = !share && status?.adminStrength === true && !policy.error;
	return (
		<div data-state="policies" data-setting="roles" className={D05_FOCUS}>
			<SettingsBody>
				<PeopleTabs />
				{!loaded ? (
					<ListLoading what="what each role may do" slow={read.slow} />
				) : tier === 't0' ? (
					<>
						<Note tone="info" title="Roles need an Ikenga server">
							Nobody else can sign in to this Ikenga. This is what each role starts with when you
							share a project from a server with accounts.
						</Note>
						<SettingsCard title="What each role may do" flush>
							<RoleTable matrix={defaultMatrix()} />
						</SettingsCard>
					</>
				) : (
					<>
						<LoadFailed what="what you may change" list={read} />
						<SettingsCard
							title={`What each role may do in ${share?.projectName ?? projectName}`}
							aside={canEdit && policy.data ? 'Changes apply at once' : undefined}
							flush
						>
							<div className="flex flex-col gap-2">
								<LoadFailed what="what each role may do" list={policy} />
								{!policy.data && !policy.error && (
									<ListLoading what="what each role may do" slow={policy.slow} />
								)}
								{policy.data && (
									<EditableRoles
										key={projectId}
										projectId={projectId}
										policy={policy}
										data={policy.data}
										canEdit={canEdit}
									/>
								)}
								{policy.data && !policy.error && !canEdit && status && (
									<p className="m-0 text-xs text-muted-foreground">
										{share
											? 'Only the owner can change this.'
											: 'To change this, sign in with your password or use a device with full control.'}
									</p>
								)}
							</div>
						</SettingsCard>
						{policy.data && (
							<Sensitive
								key={`sensitive-${projectId}`}
								projectId={projectId}
								policy={policy}
								data={policy.data}
								canEdit={canEdit}
							/>
						)}
					</>
				)}
			</SettingsBody>
		</div>
	);
}

interface EditProps {
	projectId: string;
	policy: Loaded<Policy>;
	data: Policy;
	canEdit: boolean;
}

function EditableRoles({ projectId, policy, data, canEdit }: EditProps) {
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const toggle = async (role: Role, cap: Cap) => {
		if (!canEdit || saving || !cellEditable(role, cap)) return;
		setSaving(true);
		setError(null);
		try {
			const matrix = (await accessPolicySetCell(
				projectId,
				role as Exclude<Role, 'owner'>,
				cap as Exclude<Cap, 'secrets'>,
				data.matrix[role][cap] !== 'allowed'
			)) as Matrix;
			policy.patch((p) => ({ ...p, matrix }));
		} catch (e) {
			setError(
				notDone(
					`${ROLE_NAMES[role]}, ${CAP_WORDS[cap].label.toLowerCase()} wasn’t changed.`,
					parseAccessError(e)
				)
			);
			void policy.reload();
		} finally {
			setSaving(false);
		}
	};
	return (
		<>
			<RoleTable
				matrix={data.matrix}
				saving={saving}
				onToggle={canEdit ? (role, cap) => void toggle(role, cap) : undefined}
			/>
			{error && (
				<p role="alert" className={FIELD_ERROR}>
					{error}
				</p>
			)}
		</>
	);
}

function RoleTable({
	matrix,
	saving,
	onToggle,
}: {
	matrix: Matrix;
	saving?: boolean;
	onToggle?: (role: Role, cap: Cap) => void;
}) {
	return (
		<div data-matrix="">
			<Table
				label="What each role may do"
				buttons={false}
				columns={['What they may do', ...ROLES.map((r) => ROLE_NAMES[r])]}
			>
				{CAPS.map((cap) => (
					<tr key={cap} className={ROW}>
						<th scope="row" className={cn(CELL, 'min-w-52 font-normal')}>
							<span className="block font-medium">{CAP_WORDS[cap].label}</span>
							<span className="block text-xs text-muted-foreground">
								{CAP_WORDS[cap].sub}
								{/* Said before it is turned on, as that applies at once. */}
								{cap === 'dispatch' && onToggle && `. ${filesTrust('project')}`}
							</span>
						</th>
						{ROLES.map((role) => {
							const value = matrix[role][cap];
							const yes = value === 'allowed';
							return (
								<td
									key={role}
									data-cell={value}
									className={cn(yes && role !== 'owner' ? CELL : CELL_QUIET, 'w-28')}
								>
									{role === 'owner' ? (
										'Always'
									) : value === 'never' ? (
										'Never'
									) : onToggle && cellEditable(role, cap) ? (
										<label className="inline-flex cursor-pointer items-center gap-2">
											<input
												type="checkbox"
												checked={yes}
												aria-label={`${ROLE_NAMES[role]}: ${CAP_WORDS[cap].label}`}
												// Not `disabled`: that would drop the keyboard's place.
												aria-disabled={saving}
												onChange={() => onToggle(role, cap)}
												className="h-4 w-4 accent-[var(--fg)]"
											/>
											{yes ? 'Yes' : 'No'}
										</label>
									) : yes ? (
										'Yes'
									) : (
										'No'
									)}
								</td>
							);
						})}
					</tr>
				))}
			</Table>
		</div>
	);
}

function Sensitive({ projectId, policy, data, canEdit }: EditProps) {
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const set = async (required: boolean) => {
		if (saving) return;
		setSaving(true);
		setError(null);
		try {
			await accessPolicySetOwnerApproval(projectId, required);
			policy.patch((p) => ({ ...p, ownerApprovalRequired: required }));
		} catch (e) {
			setError(notDone('This wasn’t changed.', parseAccessError(e)));
			void policy.reload();
		} finally {
			setSaving(false);
		}
	};
	const on = data.ownerApprovalRequired;
	return (
		<SettingsCard title="Extra care">
			<SettingsRow
				anchor="sensitive-requests"
				label="Sensitive requests come only to the owner"
				desc={
					<>
						Reading a secret, running a shell command, or writing outside the project. When this is
						off, anyone whose role answers requests can answer all of these except secrets.
						{error && (
							<span role="alert" className={cn(FIELD_ERROR, 'block pt-1')}>
								{error}
							</span>
						)}
					</>
				}
			>
				<span className="flex items-center gap-2 text-[13px] text-muted-foreground">
					{on ? 'On' : 'Off'}
					<Switch
						checked={on}
						disabled={!canEdit}
						aria-label="Sensitive requests come only to the owner"
						onCheckedChange={(v) => void set(v)}
					/>
				</span>
			</SettingsRow>
		</SettingsCard>
	);
}
