// Times on the People and device pages, in whole words.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
const midnight = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);
/** Whole calendar days from `from` to `to`; a changed clock doesn't matter. */
const daysBetween = (from: number, to: number) => Math.round((midnight(to) - midnight(from)) / DAY);

/** "14:32", in the reader's own style. */
export function clock(ms: number): string {
	return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** "4 November", with the year when it isn't this one. */
export function day(ms: number, now: number): string {
	const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
	return new Date(ms).toLocaleDateString(undefined, {
		day: 'numeric',
		month: 'long',
		...(sameYear ? {} : { year: 'numeric' }),
	});
}

/** "just now", "12 minutes ago", "yesterday, 17:40", "41 days ago". */
export function ago(ms: number, now: number): string {
	const past = Math.max(0, now - ms);
	if (past < MINUTE) return 'just now';
	if (past < HOUR) return `${count(Math.floor(past / MINUTE), 'minute')} ago`;
	const days = daysBetween(ms, now);
	if (days === 0) return `${count(Math.floor(past / HOUR), 'hour')} ago`;
	if (days === 1) return `yesterday, ${clock(ms)}`;
	return `${count(days, 'day')} ago`;
}

/** "today, 15:10", "tomorrow, 09:15", "in 9 days". The past reads "ended". */
export function until(ms: number, now: number): string {
	if (ms <= now) return 'ended';
	const days = daysBetween(now, ms);
	if (days === 0) return `today, ${clock(ms)}`;
	if (days === 1) return `tomorrow, ${clock(ms)}`;
	return `in ${days} days`;
}

/** "at 09:41", "yesterday", "on 3 November": after "last". */
export function lastTime(ms: number, now: number): string {
	const days = daysBetween(ms, now);
	if (days <= 0) return `at ${clock(ms)}`;
	return days === 1 ? 'yesterday' : `on ${day(ms, now)}`;
}

export function capital(words: string): string {
	return words.charAt(0).toUpperCase() + words.slice(1);
}
