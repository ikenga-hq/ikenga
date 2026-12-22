import { useEffect, useState } from 'react';

/** The current time, re-read every `everyMs`, for "4 min ago" that stays true. */
export function useNow(everyMs: number): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), everyMs);
		return () => clearInterval(t);
	}, [everyMs]);
	return now;
}
