// Where each page of a PDF stands in one long scroll.

export interface Size {
	width: number;
	height: number;
}

export const GAP = 12;
export const EDGE = 16;

export interface Layout {
	/** Of each page, and after them the end. */
	tops: number[];
	width: number;
	height: number;
}

/** Pages not opened yet are taken to be as large as the first. */
export function layOut(pages: number, sizes: ReadonlyMap<number, Size>, scale: number): Layout {
	const first = sizes.get(1) ?? { width: 612, height: 792 };
	const tops: number[] = [];
	let y = EDGE;
	let width = 0;
	for (let n = 1; n <= pages; n++) {
		const s = sizes.get(n) ?? first;
		tops.push(y);
		y += Math.floor(s.height * scale) + GAP;
		width = Math.max(width, Math.floor(s.width * scale));
	}
	tops.push(y);
	return { tops, width: width + 2 * EDGE, height: y - GAP + EDGE };
}

/** The page at `y`, from 1. */
export function pageAt({ tops }: Layout, y: number): number {
	let [low, high] = [0, tops.length - 2];
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (tops[mid] <= y) low = mid;
		else high = mid - 1;
	}
	return low + 1;
}
