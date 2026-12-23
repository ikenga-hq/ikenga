// "Invite someone": who, their role, what they can reach and until when; then
// the link, shown once (G-ACCESS §7.2). The server fixes all of it when the
// invitation is made. Nothing is sent: you pass the link on yourself.

import { useEffect, useId, useRef, useState } from 'react';

import { Dialog, DialogContent } from '@/components/ui/dialog';
import { cn } from '@/components/ui/utils';
import { accessInviteIssue, parseAccessError } from '@/lib/access/client';
import { PanelButton } from '@/components/ui/panel-button';
import { Choice, SELECT } from '@/shell/settings/section';

import { CopyLink } from './copy-link';
import {
	DAY_MS,
	ENDS_CHOICES,
	filePathProblem,
	type InviteView,
	type MemberRole,
	roleChoices,
	roleSentence,
	useRoles,
} from './members-model';
import {
	DIALOG,
	DIALOG_BODY,
	DialogFoot,
	DialogHead,
	FIELD,
	FIELD_ERROR,
	HINT,
	LABEL,
	notDone,
	RadioCards,
	serverName,
} from './parts';
import { until } from './when';

/** How long access lasts unless you choose otherwise. */
export const DEFAULT_ENDS_DAYS = 7;

export interface InviteForm {
	who: string;
	role: MemberRole;
	scope: 'project' | 'artifact';
	path: string;
	days: number | null;
}

/** What the server is asked for. A Guest always gets one file. An address is
 *  recorded as an email invitation; the link is the same either way. */
export function inviteArgs(f: InviteForm, projectId: string, now: number) {
	const who = f.who.trim();
	const scope = f.role === 'guest' ? ('artifact' as const) : f.scope;
	return {
		projectId,
		mode: /^[^\s@]+@[^\s@]+$/.test(who) ? ('email' as const) : ('link' as const),
		inviteeLabel: who,
		role: f.role,
		scope,
		...(scope === 'artifact' ? { artifactPath: f.path.trim() } : {}),
		...(f.days === null ? {} : { memberExpiresAt: now + f.days * DAY_MS }),
	};
}

export function inviteProblems(f: InviteForm): { who?: string; path?: string } {
	const oneFile = f.role === 'guest' || f.scope === 'artifact';
	const path = oneFile ? filePathProblem(f.path) : null;
	return {
		...(f.who.trim() ? {} : { who: 'Give a name or an email, so you recognise it later.' }),
		...(path ? { path } : {}),
	};
}

interface Issued {
	who: string;
	url: string;
	expiresAt: number;
	allowNewAccount: boolean;
}

export function InviteDialog({
	projectId,
	projectName,
	file,
	again,
	onClose,
	onIssued,
}: {
	projectId: string;
	projectName: string;
	/** Start on one file, by its path in the project. */
	file?: string;
	/** An invitation that ran out, to make once more. */
	again?: InviteView;
	onClose: () => void;
	onIssued?: () => void;
}) {
	const [form, setForm] = useState<InviteForm>({
		who: again?.label ?? '',
		role: again?.role ?? (file ? 'guest' : 'reviewer'),
		scope: again?.scope ?? (file ? 'artifact' : 'project'),
		path: again?.artifactPath ?? file ?? '',
		days: DEFAULT_ENDS_DAYS,
	});
	const [tried, setTried] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [issued, setIssued] = useState<Issued | null>(null);
	const roles = useRoles(projectId);
	const whoRef = useRef<HTMLInputElement>(null);
	const pathRef = useRef<HTMLInputElement>(null);
	const ids = { who: useId(), whoHint: useId(), path: useId(), pathHint: useId(), ends: useId() };
	const set = (change: Partial<InviteForm>) => setForm((f) => ({ ...f, ...change }));
	const guest = form.role === 'guest';
	const oneFile = guest || form.scope === 'artifact';
	// What one file doesn't limit is said before the link is made.
	const checking = oneFile && !roles.caps && !roles.failed;
	const problems = tried ? inviteProblems(form) : {};
	const who = form.who.trim() || 'They';

	const create = async () => {
		setTried(true);
		const wrong = inviteProblems(form);
		if (wrong.who) return whoRef.current?.focus();
		if (wrong.path) return pathRef.current?.focus();
		setBusy(true);
		setError(null);
		try {
			const out = await accessInviteIssue(inviteArgs(form, projectId, Date.now()));
			setIssued({
				who: form.who.trim(),
				url: new URL(out.url, window.location.origin).toString(),
				expiresAt: out.expiresAt,
				allowNewAccount: out.allowNewAccount,
			});
			onIssued?.();
		} catch (e) {
			setError(notDone('No invitation was made.', parseAccessError(e)));
		} finally {
			setBusy(false);
		}
	};

	if (issued) return <SendLink issued={issued} onClose={onClose} />;
	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent data-state="invite" aria-describedby={undefined} className={DIALOG}>
				<DialogHead title={`Invite someone to ${projectName}`} />
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						void create();
					}}
				>
					<div className={DIALOG_BODY}>
						<div className="flex flex-col gap-1.5">
							<label htmlFor={ids.who} className={LABEL}>
								Who is it for?
							</label>
							<input
								ref={whoRef}
								id={ids.who}
								value={form.who}
								maxLength={200}
								autoComplete="off"
								onChange={(e) => set({ who: e.target.value })}
								aria-invalid={problems.who !== undefined}
								aria-describedby={ids.whoHint}
								className={FIELD}
							/>
							<p id={ids.whoHint} className={problems.who ? FIELD_ERROR : HINT}>
								{problems.who ?? 'A name or an email, so you recognise it later. Nothing is sent.'}
							</p>
						</div>
						<RadioCards
							legend="Role"
							value={form.role}
							options={roleChoices(form.scope, roles)}
							// A Guest's access always ends, so "Never" goes when Guest is chosen.
							onChange={(role) =>
								set({
									role,
									...(role === 'guest' && form.days === null ? { days: DEFAULT_ENDS_DAYS } : {}),
								})
							}
						/>
						<div className="flex flex-wrap gap-x-5 gap-y-4">
							<div className="flex flex-col gap-1.5">
								<span className={LABEL}>Can reach</span>
								{guest ? (
									<span className="flex h-8 items-center text-[13px]">One file</span>
								) : (
									<Choice
										label="Can reach"
										value={form.scope}
										options={[
											{ value: 'project', label: `All of ${projectName}` },
											{ value: 'artifact', label: 'One file' },
										]}
										onChange={(scope) => set({ scope })}
									/>
								)}
							</div>
							<div className="flex flex-col items-start gap-1.5">
								<label htmlFor={ids.ends} className={LABEL}>
									Access ends
								</label>
								<select
									id={ids.ends}
									value={form.days ?? 'never'}
									onChange={(e) =>
										set({ days: e.target.value === 'never' ? null : Number(e.target.value) })
									}
									className={SELECT}
								>
									{ENDS_CHOICES.filter((c) => !guest || c.days !== null).map((c) => (
										<option key={c.label} value={c.days ?? 'never'}>
											{c.label}
										</option>
									))}
								</select>
							</div>
						</div>
						{oneFile && (
							<div className="flex flex-col gap-1.5">
								<label htmlFor={ids.path} className={LABEL}>
									Which file
								</label>
								<input
									ref={pathRef}
									id={ids.path}
									value={form.path}
									spellCheck={false}
									placeholder="reports/statement.md"
									onChange={(e) => set({ path: e.target.value })}
									aria-invalid={problems.path !== undefined}
									aria-describedby={problems.path ? ids.pathHint : undefined}
									className={cn(FIELD, 'font-mono text-xs')}
								/>
								{problems.path && (
									<p id={ids.pathHint} className={FIELD_ERROR}>
										{problems.path}
									</p>
								)}
							</div>
						)}
						<p className="m-0 text-muted-foreground" data-what-they-get="">
							{roleSentence(
								who,
								{ role: form.role, scope: oneFile ? 'artifact' : 'project' },
								roles
							)}{' '}
							Secrets are never shared with anyone.
						</p>
						{error && (
							<p role="alert" className={FIELD_ERROR}>
								{error}
							</p>
						)}
					</div>
					<DialogFoot>
						<PanelButton kind="quiet" disabled={busy} onClick={onClose}>
							Cancel
						</PanelButton>
						<PanelButton kind="primary" type="submit" disabled={busy || checking}>
							{busy ? 'Creating…' : 'Create link'}
						</PanelButton>
					</DialogFoot>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** The link is here once: only a fingerprint of it is kept. */
function SendLink({ issued, onClose }: { issued: Issued; onClose: () => void }) {
	const [now] = useState(() => Date.now());
	const copyRef = useRef<HTMLButtonElement>(null);
	useEffect(() => copyRef.current?.focus(), []);
	return (
		<Dialog open onOpenChange={(o) => !o && onClose()}>
			<DialogContent
				data-state="invite-created"
				aria-describedby={undefined}
				// A click beside the dialog mustn't lose a link that can't be shown again.
				onInteractOutside={(e) => e.preventDefault()}
				className={DIALOG}
			>
				<DialogHead title={`Send this link to ${issued.who}`} />
				<div className={DIALOG_BODY}>
					<CopyLink ref={copyRef} label="Invitation link" url={issued.url} />
					<div className="flex flex-col gap-2 text-muted-foreground">
						<p className="m-0">Ikenga doesn’t send it. Pass it on yourself.</p>
						<p className="m-0">
							It works once, and stops working {until(issued.expiresAt, now)}. It can’t be shown
							again: if you lose it, cancel the invitation and make another.
						</p>
						<p className="m-0" data-needs-account={issued.allowNewAccount ? undefined : ''}>
							{issued.allowNewAccount
								? `They sign in, or make an account on ${serverName()}.`
								: `They need an account on ${serverName()} already. Ask a server admin to make one.`}
						</p>
					</div>
				</div>
				<DialogFoot>
					<PanelButton kind="outline" onClick={onClose}>
						Done
					</PanelButton>
				</DialogFoot>
			</DialogContent>
		</Dialog>
	);
}
