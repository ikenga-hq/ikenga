import { type PointerEvent, useState } from 'react';

/** For a menu that is a sheet on a phone, where it covers its own button.
 *  Menus open as the finger goes down, so the same tap would go on to choose
 *  what appeared under it. A sheet opens when the tap is over. */
export function useSheet(touch: boolean) {
	const [open, setOpen] = useState(false);
	return {
		open,
		menu: { open, onOpenChange: setOpen },
		trigger: touch
			? {
					onPointerDown: (e: PointerEvent) => e.preventDefault(),
					onClick: () => setOpen(true),
				}
			: {},
	};
}
