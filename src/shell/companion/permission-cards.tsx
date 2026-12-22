// Requests the app holds for an answer (§5.6): Allow once, Always for this
// project, Deny, and five seconds to take it back before the engine is told.

import { useEffect, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { focusMarkerProps } from '@/lib/keymap/context-keys';
import { useCommands } from '@/lib/keymap/dispatcher';
import type { PermissionAlwaysOffer } from '@/lib/tauri-cmd';
import { hostDecideBlock, refreshHostDecideBlock } from '@/shell/notifications/actions';
import { RequestText } from '@/shell/notifications/needs-you-row';
import {
	type PermissionCardEntry,
	type PermissionDecision,
	useCompanionStore,
} from './companion-store';

const DECISION_TEXT: Record<PermissionDecision, string> = {
	allow: 'Allowed once',
	always: 'Allowed',
	deny: 'Denied',
};

/** A / D allow and deny the card that has focus (spec §2): one pair of
 *  registry commands for the whole list, reading which card holds focus when
 *  they fire. */
export function usePermissionKeys(cards: readonly PermissionCardEntry[]): void {
	const resolve = useCompanionStore((s) => s.resolvePermission);
	const resolveFocused = (decision: 'allow' | 'deny') => {
		const el = document.activeElement;
		// A focused button handles its own Enter / Space; A / D must not also
		// act behind its back.
		if (el instanceof HTMLButtonElement) return;
		const id =
			el instanceof Element
				? el.closest('[data-permission-card]')?.getAttribute('data-permission-card')
				: null;
		if (!id) return;
		const card = cards.find((c) => c.id === id);
		if (!card || card.status !== 'pending') return;
		// Routed to another device (§5.1): the card offers no decision.
		if (hostDecideBlock()) return;
		resolve(id, decision);
	};
	useCommands({
		'companion.permission-allow': () => resolveFocused('allow'),
		'companion.permission-deny': () => resolveFocused('deny'),
	});
}

/** `text`: the whole request as the Needs you list words it, when its row is
 *  in; until then the call as the hook sent it. */
export function PermissionCard({
	card,
	text,
	clipped,
}: {
	card: PermissionCardEntry;
	text: string | null;
	/** `text` is only the start of it. */
	clipped?: boolean;
}) {
	const undo = useCompanionStore((s) => s.undoPermission);
	const resolve = useCompanionStore((s) => s.resolvePermission);

	const title = card.kind === 'tool_use' ? `Tool use: ${card.toolName}` : card.toolName;
	// §5.1 (review WP78a-R1): an ask routed to another device offers no
	// Allow / Always / Deny here — the reason instead, as the popover does.
	const pending = card.status === 'pending';
	const [block, setBlock] = useState<string | null>(() => hostDecideBlock());
	useEffect(() => {
		if (!pending) return;
		let live = true;
		void refreshHostDecideBlock().then((b) => {
			if (live) setBlock(b);
		});
		return () => {
			live = false;
		};
	}, [pending]);
	return (
		<fieldset
			// biome-ignore lint/a11y/noNoninteractiveTabindex: the card is the focus target for A / D (spec §2)
			tabIndex={0}
			aria-label={`Permission request: ${title}`}
			{...focusMarkerProps('permission-card')}
			data-permission-card={card.id}
			data-permission-session={card.sessionId}
			data-status={card.status}
			className={cn(
				'min-w-0 rounded-[var(--radius-lg)] border p-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
				card.status === 'resolved' && 'opacity-60'
			)}
			style={
				card.status === 'resolved'
					? { borderColor: 'var(--border)' }
					: { borderColor: 'var(--achievement-mark)', background: 'var(--achievement-wash)' }
			}
		>
			<div className="text-[13px]" style={{ color: 'var(--fg)' }}>
				<span className="font-mono">{title}</span>
			</div>
			{card.prompt && (
				<p className="mt-1 text-xs" style={{ color: 'var(--fg-muted)' }}>
					{card.prompt}
				</p>
			)}
			{(text || card.toolInput) && card.status !== 'resolved' && (
				<div className="mt-2">
					<RequestText text={text || JSON.stringify(card.toolInput, null, 2)} />
				</div>
			)}
			{pending && block && (
				<div
					role="status"
					data-state="routed-away"
					className="mt-2 text-xs"
					style={{ color: 'var(--fg-muted)' }}
				>
					{block}
				</div>
			)}
			{pending && clipped && (
				<p className="m-0 mt-2 text-xs" style={{ color: 'var(--danger-text)' }}>
					This request is too long to show whole. Read the rest in its session before you allow it.
				</p>
			)}
			{pending && !block && (
				<div className="mt-3 flex flex-wrap gap-2">
					<CardButton tone="primary" onClick={() => resolve(card.id, 'allow')}>
						Allow once
					</CardButton>
					<CardButton tone="danger" onClick={() => resolve(card.id, 'deny')}>
						Deny
					</CardButton>
					{/* Last: it shows up late, and mustn't move the other two. */}
					{card.always && !clipped && (
						<CardButton
							tone="ghost"
							describedBy={`always-${card.id}`}
							onClick={() => resolve(card.id, 'always')}
						>
							Always for this project
						</CardButton>
					)}
				</div>
			)}
			{pending && !block && <AlwaysNote card={card} clipped={clipped} />}
			{card.status === 'undoable' && card.decision && (
				<div role="status" className="mt-3 flex items-center gap-2 text-xs">
					<span style={{ color: 'var(--fg)' }}>
						{card.decision === 'always'
							? 'Allowing, and saving the rule'
							: DECISION_TEXT[card.decision]}
					</span>
					<CardButton tone="ghost" onClick={() => undo(card.id)}>
						Undo
					</CardButton>
				</div>
			)}
			{card.status === 'resolved' && (
				<div className="mt-2 text-xs" style={{ color: 'var(--fg-muted)' }}>
					{card.appliedElsewhere
						? card.decision
							? 'Already applied'
							: 'No longer waiting here. If the terminal still asks, answer there.'
						: card.refused
							? 'Not answered here'
							: card.decision
								? DECISION_TEXT[card.decision]
								: 'Resolved'}
					{card.saved && (
						<span className="block [overflow-wrap:anywhere]">
							Saved <span className="font-mono">{card.saved.rule}</span> in{' '}
							<span className="font-mono">{card.saved.path}</span>. Remove it in Settings ›
							Permissions.
						</span>
					)}
					{card.error && (
						<span role="alert" className="block" style={{ color: 'var(--color-text-danger)' }}>
							{card.error}
						</span>
					)}
				</div>
			)}
		</fieldset>
	);
}

const GIT_NOTE: Partial<Record<PermissionAlwaysOffer['git'], string>> = {
	not_ignored: 'Git doesn’t ignore this file here, so a commit could share it.',
	unknown: 'Couldn’t check whether Git ignores this file.',
};

/** What Always would save and where, before anyone presses it; or why it
 *  isn't there. */
function AlwaysNote({ card, clipped }: { card: PermissionCardEntry; clipped?: boolean }) {
	const offer = clipped ? undefined : card.always;
	const why = clipped ? 'The request isn’t shown whole.' : card.alwaysWhy;
	if (!offer) {
		if (!why) return null;
		return (
			<p className="m-0 mt-3 text-xs" style={{ color: 'var(--fg-muted)' }}>
				Always isn’t offered. {why}
			</p>
		);
	}
	return (
		<div
			id={`always-${card.id}`}
			data-always-rule={offer.rule}
			className="mt-3 flex flex-col gap-1 text-xs [overflow-wrap:anywhere]"
			style={{ color: 'var(--fg-muted)' }}
		>
			<p className="m-0">
				Always saves <span className="font-mono text-[var(--fg)]">{offer.rule}</span> for you in{' '}
				{offer.project}.
			</p>
			{offer.covers && <p className="m-0">{offer.covers}</p>}
			<p className="m-0">
				File: <span className="font-mono">{offer.path}</span>
			</p>
			{GIT_NOTE[offer.git] && (
				<p className="m-0" style={{ color: 'var(--achievement-text)' }}>
					{GIT_NOTE[offer.git]}
				</p>
			)}
		</div>
	);
}

function CardButton({
	tone,
	describedBy,
	onClick,
	children,
}: {
	tone: 'primary' | 'ghost' | 'danger';
	describedBy?: string;
	onClick: () => void;
	children: React.ReactNode;
}) {
	return (
		<button
			type="button"
			aria-describedby={describedBy}
			onClick={onClick}
			className={cn(
				'inline-flex h-8 items-center rounded-[var(--radius-sm)] border px-3 text-[13px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
				tone === 'primary' &&
					'border-transparent bg-[var(--primary)] text-[var(--primary-fg)] hover:opacity-90',
				tone === 'ghost' && 'border-[var(--border)] text-[var(--fg)] hover:bg-[var(--bg-sunken)]',
				tone === 'danger' &&
					'border-[var(--color-border-danger)] text-[var(--color-text-danger)] hover:bg-[var(--danger-soft)]'
			)}
		>
			{children}
		</button>
	);
}
