// The one sheet every install goes through: what it will be able to do, and
// where agents can use it. Nothing is fetched or installed until the button
// at its foot.
//
// Everything it will be able to do is listed in full, and the button allows
// all of it. A list that couldn't be read keeps the button off.

import { type ReactNode, useId, useState } from 'react';
import {
	manifestLines,
	notAskedFor,
	type PermissionLine,
	webAccessNote,
} from '@/lib/ngwa/permission-words';
import {
	consentGroups,
	manifestHasPageOrProcess,
	type StoreManifest,
} from '@/lib/ngwa/store-detail';
import type { StoreInstallScope } from '@/lib/ngwa/use-store-install';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { ChoiceCard, SheetFrame } from './sheet-frame';

export interface InstallConsent {
	id: string;
	/** What it will be able to do. */
	says: string;
	/** Exactly which program, path, site or key. */
	exact?: string[];
	/** What the sentence leaves out. */
	detail?: ReactNode;
}

/** One line per kind of access a package declares. */
export function manifestConsents(manifest: StoreManifest): InstallConsent[] {
	const perms = (manifest.permissions ?? {}) as Record<string, unknown>;
	const out: InstallConsent[] = [];
	const add = (id: string, lines: PermissionLine[]) => {
		// One group can hold two sentences: files inside its folder, and outside.
		const bySays = new Map<string, string[]>();
		for (const l of lines) bySays.set(l.says, [...(bySays.get(l.says) ?? []), l.exact]);
		let first = true;
		for (const [says, exact] of bySays) {
			out.push({ id: first ? id : `${id}:${says}`, says, exact });
			first = false;
		}
	};
	const seen = new Set<string>();
	for (const g of consentGroups(manifest)) {
		const keys = g.id === 'fs' ? ['fs.write', 'fs.read'] : [g.id];
		for (const k of keys) seen.add(k);
		add(g.id, manifestLines(Object.fromEntries(keys.map((k) => [k, perms[k]]))));
	}
	// Anything else it declares is asked about too, by its own name.
	for (const key of Object.keys(perms)) {
		if (!seen.has(key)) add(key, manifestLines({ [key]: perms[key] }));
	}
	return out;
}

export function manifestNotAsked(manifest: StoreManifest): string | null {
	return notAskedFor(manifestLines(manifest.permissions));
}

/** The web-access note for this package, or `null` when it has no page or
 *  process (nothing that could reach the web). Shown whether or not it declares
 *  a site — see `webAccessNote`. */
export function manifestWebNote(manifest: StoreManifest): string | null {
	const declaresNet = manifestLines(manifest.permissions).some((l) => l.kind === 'net');
	return webAccessNote(manifestHasPageOrProcess(manifest), declaresNet);
}

export function InstallSheet({
	name,
	verb = 'Install',
	subtitle,
	about,
	consents,
	notAsked,
	webNote,
	brings,
	projectLabel,
	blocked = null,
	onInstall,
	onClose,
}: {
	name: string;
	verb?: 'Install' | 'Reinstall';
	subtitle?: ReactNode;
	about?: ReactNode;
	consents: readonly InstallConsent[];
	/** "It does not ask to…", when that is known. */
	notAsked?: string | null;
	/** The web-access note (`manifestWebNote`): shown for any package with a page
	 *  or a process, declared sites or not. `null`/undefined → no note. */
	webNote?: string | null;
	/** What comes along with it. */
	brings?: ReactNode;
	/** The open project, or null when there is none to choose. */
	projectLabel: string | null;
	/** Why it can't be installed from here at all. */
	blocked?: string | null;
	onInstall: (scope: StoreInstallScope) => void;
	onClose: () => void;
}) {
	const [scope, setScope] = useState<StoreInstallScope>(
		projectLabel === null ? 'personal' : 'project'
	);
	const why = useId();
	const group = useId();
	return (
		<SheetFrame
			data-install-sheet=""
			title={`${verb} ${name}?`}
			subtitle={subtitle}
			about={about}
			onClose={onClose}
			foot={
				blocked ? (
					<span id={why} data-install-blocked="">
						{blocked}
					</span>
				) : (
					'You can take this back in Ngwa.'
				)
			}
			buttons={
				<>
					<PanelButton kind="outline" onClick={onClose}>
						Cancel
					</PanelButton>
					<PanelButton
						kind="primary"
						data-install=""
						disabled={blocked !== null}
						aria-describedby={blocked ? why : undefined}
						onClick={() => {
							onInstall(scope);
							onClose();
						}}
					>
						{consents.length > 0 ? `Allow and ${verb.toLowerCase()}` : verb}
					</PanelButton>
				</>
			}
		>
			{consents.length > 0 && (
				<section aria-labelledby={`${group}-can`} data-consents="">
					<h3 id={`${group}-can`} className="pb-1 text-sm font-semibold">
						It will be able to
					</h3>
					<ul className="divide-y divide-border-soft border-t border-border-soft">
						{consents.map((c) => (
							<li
								key={c.id}
								data-consent={c.id}
								className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5"
							>
								<span className="flex min-w-0 flex-col gap-0.5">
									<span className="font-medium text-foreground">{c.says}</span>
									{c.detail && (
										<span className="text-[13px] text-muted-foreground">{c.detail}</span>
									)}
								</span>
								{c.exact && (
									<span className="flex min-w-0 flex-col items-end gap-0.5">
										{c.exact.map((x) => (
											<code
												key={x}
												className="font-mono text-xs text-foreground [overflow-wrap:anywhere]"
											>
												{x}
											</code>
										))}
									</span>
								)}
							</li>
						))}
					</ul>
				</section>
			)}
			{webNote && (
				<p data-web-note="" className="pb-3 pt-2 text-[13px] text-muted-foreground">
					{webNote}
				</p>
			)}
			{notAsked && (
				<p
					data-not-asked=""
					className="border-t border-border-soft pb-4 pt-3 text-[13px] text-muted-foreground"
				>
					{notAsked}
				</p>
			)}
			{brings && <div className="pb-4 text-[13px] text-muted-foreground">{brings}</div>}
			<fieldset className="m-0 border-0 border-t border-border-soft p-0 pt-4">
				<legend className="float-left w-full pb-2 text-sm font-semibold">
					Where agents can use it
				</legend>
				<div className="clear-both flex flex-wrap gap-3">
					{projectLabel !== null && (
						<ChoiceCard
							name={`${group}-where`}
							checked={scope === 'project'}
							title={`Only ${projectLabel}`}
							detail="This project’s sessions"
							onChoose={() => setScope('project')}
						/>
					)}
					<ChoiceCard
						name={`${group}-where`}
						checked={scope === 'personal'}
						title="Every project"
						detail="All sessions on this computer"
						onChoose={() => setScope('personal')}
					/>
				</div>
			</fieldset>
		</SheetFrame>
	);
}
