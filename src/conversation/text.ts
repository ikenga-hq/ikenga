// Text an engine or a command wrote, made safe and plain to show
// (docs/chat/spec.md §10).

// biome-ignore lint/suspicious/noControlCharactersInRegex: finding control codes is the point.
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: as above.
const DCS = /\x1b[PX^_][^\x1b]*(?:\x1b\\)?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: as above.
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: as above.
const ESC = /\x1b[ -/]*[0-~]?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: as above.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/** Characters that reorder or hide text, so it reads as something else. */
const TRICKS = /[\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: a quick test for the rare case.
const ANY_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

/** A command's output as a terminal would have left it, without its codes. */
export function plainOutput(s: string): string {
	if (!ANY_CONTROL.test(s)) return s;
	return s
		.replace(OSC, '')
		.replace(DCS, '')
		.replace(CSI, '')
		.replace(ESC, '')
		.replace(/\r+\n/g, '\n')
		.split('\n')
		.map((line) => {
			// A progress bar rewrites its line: keep what it said last.
			if (!line.includes('\r')) return line;
			return line.split('\r').findLast((part) => part !== '') ?? '';
		})
		.join('\n')
		.replace(CONTROLS, '');
}

/** What will run or change, exactly: nothing removed, and anything that would
 *  be invisible or reorder the rest written out. */
export function exactText(s: string): string {
	const name = (c: string) =>
		`⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`;
	return s.replace(/\r\n/g, '\n').replace(CONTROLS, name).replace(TRICKS, name);
}

/** 1.4 s, 12 s, 2 min 41 s, 1 h 5 min. */
export function duration(ms: number): string {
	if (ms < 950) return ms < 50 ? '0 s' : `${(ms / 1000).toFixed(1)} s`;
	const s = ms / 1000;
	if (s < 9.95) return `${s.toFixed(1).replace(/\.0$/, '')} s`;
	const whole = Math.round(s);
	if (whole < 60) return `${whole} s`;
	const min = Math.floor(whole / 60);
	if (min < 60) return whole % 60 ? `${min} min ${whole % 60} s` : `${min} min`;
	return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${Math.floor(min / 60)} h`;
}

export function money(usd: number): string {
	if (usd > 0 && usd < 0.005) return 'less than $0.01';
	return `$${usd.toFixed(2)}`;
}

export function fileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** "14:26" today, else with the date. */
export function clock(at: number, now = Date.now()): string {
	const d = new Date(at);
	const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	if (d.toDateString() === new Date(now).toDateString()) return time;
	const day = d.toLocaleDateString([], { day: 'numeric', month: 'short' });
	return `${day}, ${time}`;
}

/** `path` as seen from the project's folder. */
export function shortPath(path: string, cwd: string | null | undefined): string {
	const root = cwd?.replace(/[\\/]+$/, '');
	return root && (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`))
		? path.slice(root.length + 1)
		: path;
}
