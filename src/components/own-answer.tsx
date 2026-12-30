// The answer that belongs to a row: to a spending limit, or to GitHub.

import type { ReactNode } from 'react';

import { hasOwnAnswer } from '@/lib/own-answer';
import { serviceAskOf } from '@/lib/services';
import { spendAskOf } from '@/lib/spending';
import type { NotificationRow } from '@/lib/tauri-cmd';

import { ServiceAnswer } from './services/answer';
import { SpendAnswer } from './spending/answer';

export { hasOwnAnswer };

export function OwnAnswer({
	row,
	touch,
	onAnswered,
	children,
}: {
	row: NotificationRow;
	touch?: boolean;
	onAnswered?: () => void;
	children?: ReactNode;
}) {
	const spend = spendAskOf(row);
	const service = serviceAskOf(row);
	const same = { touch, onAnswered, about: row.title };
	if (spend) {
		return (
			<SpendAnswer {...same} requestId={spend.requestId} limitUsd={spend.limitUsd}>
				{children}
			</SpendAnswer>
		);
	}
	return service ? (
		<ServiceAnswer {...same} requestId={service.requestId}>
			{children}
		</ServiceAnswer>
	) : null;
}
