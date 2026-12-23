// What the pages call the server they talk to. Imports nothing, so a page can
// use it before anything talks to the server.

/** The desktop app. Its address names nothing a person knows. */
const inApp = () => '__TAURI_INTERNALS__' in window || '__TAURI__' in window;

/** The server, by name; "this computer" in the desktop app. */
export function hostName(): string {
	if (typeof window === 'undefined') return 'this server';
	return inApp() ? 'this computer' : window.location.hostname;
}

/** Why a request got no answer at all. */
export function unreachable(): string {
	if (typeof window !== 'undefined' && inApp()) return 'Ikenga didn’t answer. Try again.';
	return typeof navigator !== 'undefined' && navigator.onLine === false
		? 'You’re offline.'
		: `Couldn’t reach ${hostName()}. It may be off, asleep or restarting.`;
}
