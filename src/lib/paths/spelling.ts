// One file, one key. On Windows Ikenga spells the same path three ways:
// `C:/p\a\b.html` (a project's folder, then what was found in it), `C:\p\a\b.html`,
// and `\\?\C:\p\a\b.html` after a rename. Elsewhere `\` is an ordinary letter in
// a name, so only a path with a drive or a share is touched.

const WINDOWS = /^(?:[a-z]:[\\/]|\\\\|\/\/[^/]+\/)/i;

export const isWindowsPath = (path: string) => WINDOWS.test(path);

/** For comparing paths and storing things under them; not for opening one. */
export function pathKey(path: string): string {
	if (!WINDOWS.test(path)) return path;
	return path
		.replace(/\\/g, '/')
		.replace(/^\/\/\?\/UNC\//i, '//')
		.replace(/^\/\/\?\//, '')
		.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
}

/** `dir + sep + name` is `path`, spelled as it came. `dir` is `.` for a bare name. */
export function splitPath(path: string): { dir: string; sep: string; name: string } {
	const at = Math.max(path.lastIndexOf('/'), WINDOWS.test(path) ? path.lastIndexOf('\\') : -1);
	return at < 0
		? { dir: '.', sep: '/', name: path }
		: { dir: path.slice(0, at), sep: path.charAt(at), name: path.slice(at + 1) };
}
