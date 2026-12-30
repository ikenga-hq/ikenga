// The rows of a resolved menu in a dropdown (a "⋯" button). The right-click menus
// draw the same rows in `effective-context-menu.tsx`.

import {
	DropdownMenuCheckboxItem,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
} from '@/components/ui/dropdown-menu';
import { useEffectiveMenu } from '@/lib/actions/store';
import { type ResolveMenuOptions, resolveMenuItems } from './resolve';

/** Mount it only while the menu is open: it resolves what is in it. */
export function DropdownMenuRows({
	menuId,
	checked = {},
	...opts
}: { menuId: string; checked?: Readonly<Record<string, boolean>> } & ResolveMenuOptions) {
	const rows = resolveMenuItems(useEffectiveMenu(menuId), opts);
	return rows.map((row, i) =>
		row.kind === 'separator' ? (
			// biome-ignore lint/suspicious/noArrayIndexKey: separators are unkeyed structural markers
			<DropdownMenuSeparator key={`sep-${i}`} />
		) : row.display === 'checkbox' ? (
			<DropdownMenuCheckboxItem
				key={row.id}
				data-action={row.dataAction}
				checked={checked[row.id] ?? false}
				disabled={row.disabled}
				onCheckedChange={() => row.run()}
			>
				{row.label}
				{row.shortcut && (
					<span className="ml-auto text-xs text-muted-foreground">{row.shortcut}</span>
				)}
			</DropdownMenuCheckboxItem>
		) : (
			<DropdownMenuItem
				key={row.id}
				data-action={row.dataAction}
				disabled={row.disabled}
				title={row.disabledReason}
				variant={row.danger ? 'destructive' : undefined}
				onSelect={row.run}
			>
				{row.icon}
				{row.label}
				{row.shortcut && <DropdownMenuShortcut>{row.shortcut}</DropdownMenuShortcut>}
			</DropdownMenuItem>
		)
	);
}
