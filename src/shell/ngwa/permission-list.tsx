// What a package may do, one line each: the sentence, and exactly what it is
// about beside it. The same list on the install sheet, the update sheet, the
// Store panel and the item's page.

import {
	Bell,
	Bot,
	Database,
	FolderOpen,
	FolderPen,
	Globe,
	KeyRound,
	type LucideIcon,
	SquareTerminal,
	Wrench,
} from 'lucide-react';
import { cn } from '@/components/ui/utils';
import type { PermissionKind, PermissionLine } from '@/lib/ngwa/permission-words';

const ICON: Record<PermissionKind, LucideIcon> = {
	shell: SquareTerminal,
	write: FolderPen,
	net: Globe,
	key: KeyRound,
	files: FolderOpen,
	data: Database,
	agent: Bot,
	notify: Bell,
	other: Wrench,
};

export function PermissionList({
	lines,
	fresh,
	stacked,
	...rest
}: {
	lines: readonly PermissionLine[];
	/** Say "New" on each: they are what an update adds. */
	fresh?: boolean;
	/** The exact value under the sentence, for a narrow panel. */
	stacked?: boolean;
} & React.ComponentProps<'ul'>) {
	return (
		<ul {...rest} className={cn('divide-y divide-border-soft', rest.className)}>
			{lines.map((l) => {
				const Icon = ICON[l.kind];
				return (
					<li
						key={l.id}
						data-permission={l.kind}
						className="flex items-start gap-3 py-2.5 text-[13px]"
					>
						<Icon aria-hidden className="mt-0.5 h-4 w-4 flex-none text-muted-foreground" />
						<span
							className={cn(
								'flex min-w-0 flex-1 gap-x-4 gap-y-0.5',
								stacked ? 'flex-col' : 'flex-wrap items-baseline justify-between'
							)}
						>
							<span className="font-medium text-foreground">{l.says}</span>
							{l.exact && (
								<code className="min-w-0 font-mono text-xs text-foreground [overflow-wrap:anywhere]">
									{l.exact}
								</code>
							)}
						</span>
						{fresh && <span className="flex-none text-xs text-[var(--achievement-text)]">New</span>}
					</li>
				);
			})}
		</ul>
	);
}
