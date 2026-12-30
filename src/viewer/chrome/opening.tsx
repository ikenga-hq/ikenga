// While a file opens. Nothing at first: most are there at once, and a flash of grey
// says less than nothing. Then its shape, and after a while that it is still opening.

import { useEffect, useState } from 'react';
import { fsStat } from '@/lib/tauri-cmd';
import { sizeText } from '@/lib/work-lists/words';

const SHAPE_AFTER_MS = 300;
const SAY_AFTER_MS = 2000;
const LINES = ['w-[86%]', 'w-[70%]', 'w-[78%]', 'w-[57%]', 'w-[74%]'];

export function Opening({ path, note }: { path: string; note?: string }) {
	const [stage, setStage] = useState(0);
	const [size, setSize] = useState<number | null>(null);
	useEffect(() => {
		let on = true;
		setStage(0);
		setSize(null);
		const shape = setTimeout(() => setStage(1), SHAPE_AFTER_MS);
		const say = setTimeout(() => {
			setStage(2);
			Promise.resolve(fsStat(path)).then(
				(s) => on && s && setSize(s.size),
				() => {}
			);
		}, SAY_AFTER_MS);
		return () => {
			on = false;
			clearTimeout(shape);
			clearTimeout(say);
		};
	}, [path]);
	return (
		<div data-state="opening" className="flex h-full flex-col gap-3.5 overflow-hidden p-4">
			{stage > 0 &&
				LINES.map((w) => (
					<div key={w} aria-hidden className={`h-2.5 shrink-0 rounded-full bg-[var(--bg-raised)] ${w}`} />
				))}
			<p role="status" className="text-[13px] text-muted-foreground">
				{stage < 2 ? (
					<span className="sr-only">Opening…</span>
				) : (
					['Still opening.', note ?? (size !== null && `It is ${sizeText(size)}.`)]
						.filter(Boolean)
						.join(' ')
				)}
			</p>
		</div>
	);
}
