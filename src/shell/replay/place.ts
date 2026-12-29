// Where a file that a record names is for this computer, by the letters alone. A record can say
// anything, so nothing is looked up here, and only what lies where the person works gets a button.

import { isUnderProjectRoot } from '@/lib/paths/project-root';
import { isWindowsPath, leadsAway, pathKey } from '@/lib/paths/spelling';
import type { ReplayInWsl } from '@/lib/tauri-cmd';
import { toWslPath } from '@/terminal/claude-wrap';

export interface Here {
	/** The folder it worked in, spelled as the paths of the record are. */
	cwd: string | null;
	wsl: ReplayInWsl | null;
	/** The folders of the person's projects. */
	roots: readonly string[];
}

export type Place =
	/** `inWsl`: looking there can start WSL. */
	{ path: string; inWsl: boolean } | { path: null; why: string };

/** Names Windows would make something else of (`win_path::is_name`). */
const ODD = /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])\s*(?:\.|$)/i;
/** `valid_distro_name` in `wsl_health.rs`. */
const DISTRO = /^(?!-)[A-Za-z0-9._-]{1,64}$/;
const SHARE = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)/i;

const no = (why: string): Place => ({ path: null, why });
/** Windows doesn't tell `A` from `a`, and WSL's share has two names. */
const windowsKey = (p: string) =>
	pathKey(p)
		.replace(/^\/\/wsl\$\//i, '//wsl.localhost/')
		.toLowerCase();

export function placeOf(named: string, { cwd, wsl, roots }: Here): Place {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what is looked for
	if (!named || /[\u0000-\u001f\u007f]/.test(named)) return no('This isn’t the name of a file.');
	const onWindows = wsl !== null || (cwd !== null && isWindowsPath(cwd)) || isWindowsPath(named);
	const parts = named.split(onWindows ? /[\\/]/ : '/');
	const outside = no('It’s outside this session’s folder and your projects.');
	if (parts.includes('..')) return outside;
	const whole = named.startsWith('/') || isWindowsPath(named);
	if (!whole && !cwd) return no('The record doesn’t say in which folder it is.');
	const path = whole ? named : `${cwd?.replace(/[\\/]+$/, '')}/${named}`;
	if (!onWindows) {
		const inside = [cwd, ...roots].some((r) => r && isUnderProjectRoot(path, r));
		return inside ? { path, inWsl: false } : outside;
	}

	const linux = path.startsWith('/') && !isWindowsPath(path);
	let there = path;
	if (linux) {
		const drive = /^\/mnt\/([a-z])\/(.+)$/i.exec(path);
		const distro = wsl ? wsl.distro : SHARE.exec(cwd ?? '')?.[1];
		if (drive) there = `${drive[1]?.toUpperCase()}:\\${drive[2]?.replace(/\//g, '\\')}`;
		else if (!distro) return no('It’s in WSL, and Ikenga doesn’t know in which distribution.');
		else if (!DISTRO.test(distro)) return no('It’s in WSL, under a name that can’t be opened.');
		else there = `\\\\wsl.localhost\\${distro}${path.replace(/\//g, '\\')}`;
	}
	const isIn = (folder: string) => isUnderProjectRoot(windowsKey(there), windowsKey(folder));
	const inside =
		(linux && cwd !== null && isUnderProjectRoot(path, toWslPath(cwd))) ||
		[...(cwd && isWindowsPath(cwd) ? [cwd] : []), ...roots].some(isIn);
	if (!inside) return outside;
	const home = linux ? 'C:\\' : cwd && isWindowsPath(cwd) ? cwd : 'C:\\';
	const near = [home, ...roots.filter(isIn)].some((r) => !leadsAway(there, r));
	if (!near) return no('It’s on another computer.');
	const names = pathKey(there)
		.replace(/^[A-Z]:|^\/\/[^/]+\/[^/]+/, '')
		.split('/');
	if (names.some((n) => ODD.test(n))) return no('Windows can’t open a file with this name.');
	return { path: there, inWsl: SHARE.test(there) };
}

/** Whether two names in one record are the same file. */
export const fileKey = (path: string, cwd: string | null): string => {
	const win = isWindowsPath(path) || (cwd !== null && isWindowsPath(cwd));
	const p = win ? path.replace(/\\/g, '/') : path;
	const whole = p.startsWith('/') || isWindowsPath(p) || !cwd;
	const all = whole ? p : `${(win ? cwd.replace(/\\/g, '/') : cwd).replace(/\/+$/, '')}/${p}`;
	const plain = all.replace(/\/(?:\.?\/)+/g, (m, at) => (at === 0 ? m : '/'));
	return win ? windowsKey(plain) : plain;
};
