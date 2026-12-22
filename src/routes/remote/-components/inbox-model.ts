// The remote inbox's read model (G-ACCESS §5.7, WP-75). The daemon's
// post-hook annotates every `permission` row with `can_decide` /
// `waiting_on` for THIS request; the card renders
// read-only with the reason whenever `can_decide` is false (D-05
// `remote-client` side note, D-7). The daemon decides — this only words it.

import type { AccessStatus } from '@/lib/access/client';
import { TIER_WORDS } from '@/lib/access/words';

import { type AnnotatedRow, inboxReadOnlyReason } from './remote-model';

/** A row with the post-hook's fields. */
export type InboxRow = AnnotatedRow;

/**
 * Why a card is read-only on this device, or `null` when it is live.
 * `routedDevice` is the device "this device only" names, when known.
 */
export function inboxCardReason(
	row: InboxRow,
	status: AccessStatus,
	routedDevice: string | null
): string | null {
	if (row.resolvedAt) return 'Already answered';
	if (row.can_decide === true) return null;
	switch (row.waiting_on) {
		case 'owner':
			return 'Waiting on the Owner';
		case 'device':
			return routedDevice
				? `Answer on ${routedDevice} (this device only)`
				: 'Answer on the device chosen for asks (this device only)';
		case 'approve':
			return `This device can’t answer requests: it is set to ${TIER_WORDS[status.credential.tier].label}`;
		default:
			break;
	}
	if (row.dedupeKey?.startsWith('permission:terminal:')) {
		return 'Claude is asking in its terminal — answer it there';
	}
	return inboxReadOnlyReason(row, status);
}

/** Whether any card waits on the routed device (worth naming it). */
export function needsRoutedDevice(rows: readonly InboxRow[]): boolean {
	return rows.some((r) => !r.resolvedAt && r.waiting_on === 'device');
}

/** The refusal copy for a decide that raced a change (§9.1 codes). */
export function decideErrorCopy(code: string | null, message: string): string {
	switch (code) {
		case 'conflict':
			return 'Already answered, or it timed out.';
		case 'routing_refused':
			return 'Asks are answered on another device now.';
		case 'owner_approval_required':
			return 'This one needs the Owner.';
		case 'answer_in_terminal':
			return 'Answer this in its terminal.';
		default:
			return message;
	}
}
