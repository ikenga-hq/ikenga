// Requests that are answered with more than Allow or Deny: an amount, or after
// reading all of what would be sent. They are `system` rows, a kind that can be
// muted; something waits until somebody answers, so they are listed anyway.

import { serviceAskOf } from '@/lib/services';
import { spendAskOf } from '@/lib/spending';
import type { NotificationRow } from '@/lib/tauri-cmd';

export const hasOwnAnswer = (row: Pick<NotificationRow, 'action'>): boolean =>
	spendAskOf(row) !== null || serviceAskOf(row) !== null;
