// Set a service up, or replace or remove what is saved for it. A saved key is
// never read back, so the fields always start empty.

import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { ConnectorTestResult } from '@/lib/onboarding/connectors';
import { secretsDelete, secretsSet } from '@/lib/tauri-cmd';
import { confirm as confirmDialog } from '@/lib/transport/dialog-shim';
import { errorText } from '@/shell/settings/section';
import { listNames, type ServiceView, saveAs } from './services-model';

export function ServiceDialog({
	view,
	onClose,
	onSaved,
}: {
	view: ServiceView;
	onClose: () => void;
	onSaved: () => void;
}) {
	const { def, saved, usedBy } = view;
	const [values, setValues] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [check, setCheck] = useState<ConnectorTestResult | null>(null);
	const incomplete = def.fields.some((f) => f.required && !values[f.id]?.trim());

	async function run(what: string, op: () => Promise<void>, close = true) {
		setBusy(true);
		setError(null);
		try {
			await op();
			if (close) {
				onSaved();
				onClose();
			}
		} catch (e) {
			setError(`${what}: ${errorText(e)}`);
		} finally {
			setBusy(false);
		}
	}

	const save = () =>
		run('Couldn’t save it', async () => {
			if (def.connector) {
				await def.connector.write(values);
				return;
			}
			for (const f of def.fields) {
				const value = values[f.id]?.trim();
				const key = saveAs(f, view.savedKeys);
				if (key && value) await secretsSet(key, value);
			}
		});

	async function remove() {
		const ok = await confirmDialog(
			usedBy.length > 0
				? `${listNames(usedBy)} can’t use ${def.name} until you set it up again. Ikenga keeps no copy.`
				: `Nothing installed uses ${def.name}. Ikenga keeps no copy.`,
			{ title: `Remove ${def.name}?`, kind: 'warning', okLabel: 'Remove' }
		);
		if (!ok) return;
		await run('Couldn’t remove it', async () => {
			// Each key on its own: `clear()` hides a key it couldn't delete.
			for (const key of view.savedKeys) await secretsDelete(key);
			if (def.id === 'supabase') await def.connector?.clear?.();
		});
	}

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>
						{saved ? `Replace what’s saved for ${def.name}` : `Set up ${def.name}`}
					</DialogTitle>
					<DialogDescription>
						{saved
							? 'What’s saved is never shown. Fill this in only to replace it.'
							: 'Keys are encrypted on this computer. Once saved, they aren’t shown again.'}
					</DialogDescription>
				</DialogHeader>
				<form
					id="service-form"
					className="space-y-3"
					onSubmit={(e) => {
						e.preventDefault();
						if (!incomplete && !busy) void save();
					}}
				>
					{def.fields.map((f, i) => (
						<div key={f.id} className="space-y-1">
							<label htmlFor={`service-${f.id}`} className="text-xs text-muted-foreground">
								{f.label}
								{!f.required && ' (optional)'}
							</label>
							<Input
								id={`service-${f.id}`}
								data-testid={`service-field-${def.id}-${f.id}`}
								type={f.hidden ? 'password' : 'text'}
								autoComplete="off"
								autoFocus={i === 0}
								spellCheck={false}
								value={values[f.id] ?? ''}
								onChange={(e) => {
									setCheck(null);
									setValues((v) => ({ ...v, [f.id]: e.target.value }));
								}}
								placeholder={f.placeholder}
								disabled={busy}
								className="font-mono text-[13px] md:text-[13px]"
							/>
							{f.hint && <p className="m-0 text-xs text-muted-foreground">{f.hint}</p>}
						</div>
					))}
					{check && (
						<p role={check.ok ? 'status' : 'alert'} className="m-0 text-xs text-foreground">
							{check.ok ? 'These work.' : `These don’t work: ${check.message ?? 'no reason given'}`}
						</p>
					)}
					{error && (
						<p role="alert" className="m-0 text-xs text-[var(--danger-text)]">
							{error}
						</p>
					)}
				</form>
				<DialogFooter className="sm:justify-between">
					<div className="flex gap-2">
						{saved && (
							<Button variant="outline" disabled={busy} onClick={() => void remove()}>
								Remove…
							</Button>
						)}
						{def.connector?.test && (
							<Button
								variant="ghost"
								disabled={busy || incomplete}
								onClick={() =>
									void run(
										'Couldn’t check them',
										async () => setCheck((await def.connector?.test?.(values)) ?? null),
										false
									)
								}
							>
								Check what I typed
							</Button>
						)}
					</div>
					<div className="flex gap-2">
						<Button variant="ghost" disabled={busy} onClick={onClose}>
							Cancel
						</Button>
						<Button type="submit" form="service-form" disabled={busy || incomplete}>
							{busy ? 'Saving…' : saved ? 'Replace' : 'Save'}
						</Button>
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
