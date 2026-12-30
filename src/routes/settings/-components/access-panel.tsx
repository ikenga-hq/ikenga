// Why one of them can or can't use a service: each key, where it is kept, how
// it reaches them and when it was last given out. Read only.

import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { PanelButton } from '@/components/ui/panel-button';
import type { KeyLastUse, PackageAccess, SavedKey } from '@/lib/access/client';
import { DIALOG, DIALOG_BODY, DialogFoot, DialogHead, LINK_BUTTON } from '@/shell/people/parts';
import { ago } from '@/shell/people/when';
import {
	type AccessRow,
	type AccessService,
	asksOf,
	CAN_WORDS,
	type Can,
	can,
	lastUse,
	mentionsOf,
	type Names,
	placeWords,
	WAY_WORDS,
	whyNot,
} from './access-model';

export interface Opened {
	row: AccessRow;
	service: AccessService;
	/** The square it was opened from, which gets the focus back. */
	from: HTMLElement;
}

export function AccessPanel({
	opened: { row, service, from },
	last,
	locked,
	names,
	onClose,
}: {
	opened: Opened;
	/** `null`: the log couldn't be read. */
	last: readonly KeyLastUse[] | null;
	locked: boolean;
	names: Names;
	onClose: () => void;
}) {
	const value = can(row, service);
	return (
		<PanelFrame
			title={`${row.name} and ${service.name}`}
			value={value}
			from={from}
			onClose={onClose}
			sub={
				<>
					{CAN_WORDS[value]}
					{value === 'can' &&
						locked &&
						service.keys.length > 0 &&
						', once your secrets are unlocked'}
				</>
			}
		>
			<Why row={row} service={service} last={last} names={names} />
		</PanelFrame>
	);
}

export function PanelFrame({
	title,
	sub,
	value,
	from,
	links = true,
	children,
	onClose,
}: {
	title: string;
	sub: ReactNode;
	value: Can;
	/** Gets the focus back. */
	from: HTMLElement;
	/** Whether Services and Secrets can change any of this. */
	links?: boolean;
	children: ReactNode;
	onClose: () => void;
}) {
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				className={DIALOG}
				data-access-panel={value}
				onCloseAutoFocus={(e) => {
					e.preventDefault();
					from.focus();
				}}
			>
				<DialogHead title={title}>{sub}</DialogHead>
				<div className={DIALOG_BODY}>{children}</div>
				<DialogFoot>
					{links && (
						<>
							<Link to="/settings/services" className={LINK_BUTTON} onClick={onClose}>
								Open Services
							</Link>
							<Link to="/settings/secrets" className={LINK_BUTTON} onClick={onClose}>
								Open Secrets
							</Link>
						</>
					)}
					<PanelButton kind="outline" onClick={onClose}>
						Close
					</PanelButton>
				</DialogFoot>
			</DialogContent>
		</Dialog>
	);
}

/** One key: its name, and lines about it. */
export function Key({ name, children }: { name: string; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-0.5 rounded-[var(--radius-md)] border border-[var(--edge)] px-3 py-2">
			<p className="m-0 font-mono text-xs text-foreground [overflow-wrap:anywhere]">{name}</p>
			<div className="flex flex-col gap-0.5 text-xs leading-relaxed text-muted-foreground">
				{children}
			</div>
		</div>
	);
}

const usedWords = (at: number | null, by = '') =>
	at === null ? `No use${by} recorded yet` : `Last used${by} ${ago(at, Date.now())}`;

function Why({
	row,
	service,
	last,
	names,
}: {
	row: AccessRow;
	service: AccessService;
	last: readonly KeyLastUse[] | null;
	names: Names;
}) {
	const place = (k: SavedKey) => placeWords(k, names);
	const settings = service.inSettings && row.kind === 'you' && (
		<p className="m-0">Its address and public key are kept with the settings.</p>
	);
	if (row.kind !== 'package') {
		return (
			<>
				<p className="m-0">
					{row.kind === 'you'
						? 'These are your keys. You can replace or remove them, but Ikenga doesn’t show one again once it’s saved.'
						: service.keys.length > 0
							? `${row.name} runs as you, so it can ask Ikenga for any saved key. The log says that a program asked, not which agent.`
							: 'No key is saved for this, so there is nothing to ask Ikenga for.'}
				</p>
				{settings}
				{service.keys.map((k) => (
					<Key key={`${k.scope}:${k.scopeId}:${k.name}`} name={k.name}>
						<span>{place(k)}</span>
						{last && <span>{usedWords(lastUse(last, k))}</span>}
					</Key>
				))}
			</>
		);
	}
	return <WhyPackage pkg={row.pkg} service={service} last={last} names={names} />;
}

export function WhyPackage({
	pkg,
	service,
	last,
	names,
}: {
	pkg: PackageAccess;
	service: { id: string; keys: ReadonlyArray<{ name: string }> };
	last: readonly KeyLastUse[] | null;
	names: Names;
}) {
	const place = (k: SavedKey) => placeWords(k, names);
	const asks = asksOf(pkg, service);
	const mentions = mentionsOf(pkg, service);
	return (
		<>
			{pkg.projectId && (
				<p className="m-0">
					Only runs in the project {names.project(pkg.projectId) ?? pkg.projectId}.
				</p>
			)}
			{asks.map((a) => (
				<Key key={`${a.key}:${a.way}`} name={a.key}>
					<span>{whyNot(a) ?? WAY_WORDS[a.way]}</span>
					{a.from && <span>{place(a.from)}</span>}
					{a.from && last && (
						<span>{usedWords(lastUse(last, a.from, pkg.id), ' by this package')}</span>
					)}
				</Key>
			))}
			{mentions.length > 0 && (
				<Key name={mentions.join(', ')}>
					<span>
						The package lists {mentions.length === 1 ? 'this' : 'these'}, but not how it would use a
						key. Ikenga doesn’t hand it over by itself.
					</span>
				</Key>
			)}
			{asks.length === 0 && mentions.length === 0 && (
				<p className="m-0">{pkg.name} doesn’t ask for a key of this service.</p>
			)}
		</>
	);
}
