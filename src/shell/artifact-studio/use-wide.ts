import { useCallback, useRef, useState } from 'react';

/** Whether the box is at least `from` wide. */
export function useWide(from: number) {
	const [wide, setWide] = useState(true);
	const seen = useRef<ResizeObserver | null>(null);
	// A callback: the box can come later than the component.
	const box = useCallback(
		(el: HTMLDivElement | null) => {
			seen.current?.disconnect();
			if (!el || typeof ResizeObserver === 'undefined') return;
			seen.current = new ResizeObserver(
				() => el.clientWidth > 0 && setWide(el.clientWidth >= from)
			);
			seen.current.observe(el);
		},
		[from]
	);
	return { box, wide };
}
