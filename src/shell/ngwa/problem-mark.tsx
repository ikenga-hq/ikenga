// How a row says something is wrong, waiting or new. The words carry it; the
// colour only helps.

import { cn } from '@/components/ui/utils';
import type { EquipRow, Problem } from '@/lib/ngwa/equipment';

export const PROBLEM_TEXT: Record<Problem['tone'], string> = {
	danger: 'text-[var(--danger-text)]',
	waiting: 'text-[var(--achievement-text)]',
	info: 'text-[var(--info-text)]',
};

export function RowState({ row }: { row: EquipRow }) {
	const [first, ...rest] = row.problems;
	if (first) {
		return (
			<span className={cn('text-[13px]', PROBLEM_TEXT[first.tone])}>
				{first.short}
				{rest.length > 0 && ` and ${rest.length} more`}
			</span>
		);
	}
	return row.off ? <span className="text-[13px] text-muted-foreground">Off</span> : null;
}
