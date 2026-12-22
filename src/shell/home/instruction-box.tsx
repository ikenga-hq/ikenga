// Home's instruction box: the Companion's own bar in Home's look. Two boxes
// would share one draft and one target while looking like two, so it shows
// only when the Companion's isn't on screen, and on one Home at a time (two
// panes can both show Home).

import { useEffect, useId, useRef, useState } from 'react';
import { create } from 'zustand';
import { useCompanionStore } from '@/shell/companion/companion-store';
import { onCycleKey } from '@/shell/companion/cycle-target';
import { DispatchBar } from '@/shell/companion/dispatch-bar';
import { useSeatRoster } from '@/shell/companion/seat-roster';

const useHomesOnScreen = create<{ ids: string[] }>(() => ({ ids: [] }));

/** True for the first Home on screen. */
function useIsFirstHome(): boolean {
	const id = useId();
	useEffect(() => {
		useHomesOnScreen.setState((s) => ({ ids: [...s.ids, id] }));
		return () => useHomesOnScreen.setState((s) => ({ ids: s.ids.filter((x) => x !== id) }));
	}, [id]);
	return useHomesOnScreen((s) => s.ids[0] === id);
}

export function InstructionBox({ start }: { start: boolean }) {
	const roster = useSeatRoster();
	const first = useIsFirstHome();
	const companionOpen = useCompanionStore((s) => s.state === 'expanded');
	// Changing shape swaps the field out, so never while someone is in it.
	const [shape, setShape] = useState(start);
	const [inUse, setInUse] = useState(false);
	const ref = useRef<HTMLElement | null>(null);
	useEffect(() => {
		if (!inUse) setShape(start);
	}, [start, inUse]);
	if (!first || companionOpen) return null;
	return (
		<section
			ref={ref}
			aria-label="Give an instruction"
			onKeyDown={(e) => onCycleKey(e, roster)}
			onFocus={() => setInUse(true)}
			onBlur={(e) => setInUse(Boolean(ref.current?.contains(e.relatedTarget)))}
		>
			<DispatchBar roster={roster} look={shape ? 'home-start' : 'home'} />
		</section>
	);
}
