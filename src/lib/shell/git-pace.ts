// How often git is read by itself. What takes long in a large project is done less
// often, so that the marks don't keep a core busy.

const TIMES = 10;
const took = new Map<string, number>();

/** Run `read`, and remember for `key` how long it took, a failure too. */
export async function timed<T>(key: string, read: () => Promise<T>): Promise<T> {
	const from = performance.now();
	try {
		return await read();
	} finally {
		took.set(key, performance.now() - from);
	}
}

/** The pause before the next one: ten times what the last took, and at least `least` ms. */
export const pauseFor = (key: string, least: number) =>
	Math.max(least, Math.round((took.get(key) ?? 0) * TIMES));
