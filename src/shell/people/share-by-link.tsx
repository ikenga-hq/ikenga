// "Share … by link": a link to one file, for someone with no account. The
// link is shown once; only a fingerprint of it is kept on the server.

import { useEffect, useId, useRef, useState } from 'react';

import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { accessFileLinkCreate, parseAccessError } from '@/lib/access/client';
import { PanelButton } from '@/components/ui/panel-button';
import { Choice } from '@/shell/settings/section';

import { CopyLink } from './copy-link';
import {
	createArgs,
	DEFAULT_LINK_DAYS,
	LINK_EXPIRY_CHOICES,
	PASSCODE_MIN,
	passcodeProblem,
} from './file-link-model';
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
} from './parts';
import { until } from './when';

interface Made {
	url: string;
	expiresAt: number | null;
	hasPasscode: boolean;
}

export function ShareByLinkDialog({
	path,
	onClose,
	onInvite,
}: {
	/** Absolute path of the file on the server. */
	path: string;
	onClose: () => void;
	/** Invite someone with an account to this file instead. */
	onInvite?: () => void;
}) {
	const name = path.split('/').pop() || path;
	const [days, setDays] = useState<number | null>(DEFAULT_LINK_DAYS);
	const [asks, setAsks] = useState(false);
	const [passcode, setPasscode] = useState('');
	const [tried, setTried] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [made, setMade] = useState<Made | null>(null);
	const field = useRef<HTMLInputElement>(null);
	const copyRef = useRef<HTMLButtonElement>(null);
	const ids = { asks: useId(), asksHint: useId(), passcode: useId(), hint: useId() };
	const problem = asks
		? passcode === ''
			? `Type a passcode of ${PASSCODE_MIN} characters or more, or turn this off.`
			: passcodeProblem(passcode)
		: null;

	useEffect(() => {
		if (made) copyRef.current?.focus();
	}, [made]);

	const create = async () => {
		setTried(true);
		if (problem) return field.current?.focus();
		setBusy(true);
		setError(null);
		try {
			const out = await accessFileLinkCreate(
				createArgs({ path, days, passcode: asks ? passcode : '' })
			);
			setPasscode('');
			setMade({
				url: new URL(out.url, window.location.origin).toString(),
				expiresAt: out.expiresAt,
				hasPasscode: out.hasPasscode,
			});
		} catch (e) {
			setError(notDone('No link was made.', parseAccessError(e)));
		} finally {
			setBusy(false);
		}
	};

	if (made) {
		return (
			<Dialog open onOpenChange={(o) => !o && onClose()}>
				<DialogContent
					data-state="file-link-created"
					aria-describedby={undefined}
					// A click beside the dialog mustn't lose a link that can't be shown again.
					onInteractOutside={(e) => e.preventDefault()}
					className={DIALOG}
				>
					<DialogHead title={`Send the link to ${name}`} />
					<div className={DIALOG_BODY}>
						<CopyLink ref={copyRef} label="Link" url={made.url} />
						<div className="flex flex-col gap-2 text-muted-foreground">
							<p className="m-0">
								Anyone with the link can open this file
								{made.hasPasscode ? ' once they type the passcode' : ''}.{' '}
								{made.expiresAt === null
									? 'It works until you turn it off.'
									: `It stops working ${until(made.expiresAt, Date.now())}.`}
							</p>
							<p className="m-0" data-link-once="">
								It can’t be shown again. If you lose it, turn it off in Settings, People, Links to
								files, and make another.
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

	return (
		<Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
			<DialogContent data-state="file-link-form" className={DIALOG}>
				<DialogHead title={`Share ${name} by link`}>
					Anyone with the link can open this one file. They don’t need an account, and they can’t
					see anything else.
				</DialogHead>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						void create();
					}}
				>
					<div className={DIALOG_BODY}>
						<div className="flex flex-col items-start gap-1.5">
							<span className={LABEL}>Link stops working</span>
							<Choice
								label="Link stops working"
								value={String(days)}
								options={LINK_EXPIRY_CHOICES.map((c) => ({
									value: String(c.days),
									label: c.label,
								}))}
								onChange={(v) => setDays(v === 'null' ? null : Number(v))}
							/>
						</div>
						<div className="flex items-center gap-4">
							<div className="min-w-0 flex-1">
								<label htmlFor={ids.asks} className={LABEL}>
									Ask for a passcode
								</label>
								<p id={ids.asksHint} className={HINT}>
									Tell them the passcode separately from the link.
								</p>
							</div>
							<Switch
								id={ids.asks}
								checked={asks}
								onCheckedChange={(on) => {
									setAsks(on);
									setPasscode('');
									setTried(false);
								}}
								aria-describedby={ids.asksHint}
							/>
						</div>
						{asks && (
							<div className="flex flex-col gap-1.5">
								<label htmlFor={ids.passcode} className={LABEL}>
									Passcode
								</label>
								<input
									ref={field}
									id={ids.passcode}
									type="password"
									autoComplete="new-password"
									value={passcode}
									onChange={(e) => setPasscode(e.target.value)}
									aria-invalid={tried && problem !== null}
									aria-describedby={ids.hint}
									className={FIELD}
								/>
								<p id={ids.hint} className={tried && problem ? FIELD_ERROR : HINT}>
									{tried && problem ? problem : `At least ${PASSCODE_MIN} characters.`}
								</p>
							</div>
						)}
						<p className="m-0 text-muted-foreground">
							Every open is recorded. Ikenga tells you the first time.
						</p>
						{onInvite && (
							<p className="m-0 text-muted-foreground">
								Do they have an account here?{' '}
								<button
									type="button"
									onClick={onInvite}
									className="text-foreground underline underline-offset-2"
								>
									Invite them to this file instead
								</button>
							</p>
						)}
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
						<PanelButton kind="primary" type="submit" disabled={busy}>
							{busy ? 'Creating…' : 'Create link'}
						</PanelButton>
					</DialogFoot>
				</form>
			</DialogContent>
		</Dialog>
	);
}
