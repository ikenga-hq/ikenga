import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { FileProblem } from '../chrome/file-problem';
import { decodeForView } from '../editing/text-document';
import { type LoadedFile, WithFile } from '../lib/with-file';

interface PenViewProps {
	path: string;
}

// Pencil (.pen) files are JSON. v1 renders a tree on the left (frames →
// sections → elements) and the JSON of the selected node on the right. A
// rasterized preview is left to a later iteration — would require either
// the Pencil MCP (unstable) or a Rust-side rasterizer.
//
// The structure varies between Pencil versions. We do a defensive walk: any
// object becomes a node, arrays become indexed children, primitive leaves
// stop the walk.
export function PenView({ path }: PenViewProps) {
	return <WithFile path={path}>{(file) => <PenTree file={file} />}</WithFile>;
}

function PenTree({ file }: { file: LoadedFile }) {
	const [selected, setSelected] = useState<string[]>([]);
	const parsed = useMemo<{ doc: unknown } | { why: string }>(() => {
		try {
			return { doc: JSON.parse(decodeForView(file.bytes)) };
		} catch (e) {
			return { why: e instanceof Error ? e.message : String(e) };
		}
	}, [file]);

	const selectedValue = useMemo(
		() => ('doc' in parsed ? getAt(parsed.doc, selected) : undefined),
		[parsed, selected]
	);

	if ('why' in parsed) {
		return <FileProblem path={file.path} problem={{ kind: 'broken', detail: parsed.why }} />;
	}

	return (
		<div className="grid h-full grid-cols-[280px_1fr]">
			<div className="overflow-auto border-r border-border bg-muted/10 p-2 text-xs">
				<PenNode
					label="(root)"
					value={parsed.doc}
					path={[]}
					selected={selected}
					onSelect={setSelected}
				/>
			</div>
			<div className="overflow-auto px-4 py-3 font-mono text-xs">
				<pre className="whitespace-pre-wrap break-words">
					{selectedValue === undefined
						? 'Select a node from the tree.'
						: safeStringify(selectedValue)}
				</pre>
			</div>
		</div>
	);
}

function PenNode({
	label,
	value,
	path,
	selected,
	onSelect,
}: {
	label: string;
	value: unknown;
	path: string[];
	selected: string[];
	onSelect: (p: string[]) => void;
}) {
	const isObj = value !== null && typeof value === 'object';
	const isArr = Array.isArray(value);
	const [open, setOpen] = useState(path.length < 2);
	const isSelected = selected.length === path.length && selected.every((s, i) => s === path[i]);

	const childEntries = useMemo<Array<[string, unknown]>>(() => {
		if (!isObj) return [];
		if (isArr) return (value as unknown[]).map((v, i) => [String(i), v]);
		return Object.entries(value as Record<string, unknown>);
	}, [value, isObj, isArr]);

	return (
		<div>
			<button
				onClick={() => {
					onSelect(path);
					if (isObj) setOpen((o) => !o);
				}}
				className={
					isSelected
						? 'flex w-full items-center gap-1 rounded bg-primary/10 px-1 py-0.5 text-left text-primary'
						: 'flex w-full items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-muted/50'
				}
			>
				{isObj ? (
					open ? (
						<ChevronDown className="h-3 w-3 shrink-0" />
					) : (
						<ChevronRight className="h-3 w-3 shrink-0" />
					)
				) : (
					<span className="w-3 shrink-0" />
				)}
				<span className="truncate">
					{label}
					{isObj && (
						<span className="ml-1 text-muted-foreground">
							{isArr ? `[${childEntries.length}]` : `{${childEntries.length}}`}
						</span>
					)}
					{!isObj && <span className="ml-1 text-muted-foreground">{previewLeaf(value)}</span>}
				</span>
			</button>
			{isObj && open && (
				<div className="ml-3 border-l border-border pl-2">
					{childEntries.map(([key, child]) => (
						<PenNode
							key={key}
							label={key}
							value={child}
							path={[...path, key]}
							selected={selected}
							onSelect={onSelect}
						/>
					))}
				</div>
			)}
		</div>
	);
}

function getAt(value: unknown, path: string[]): unknown {
	let cur: unknown = value;
	for (const seg of path) {
		if (cur === null || typeof cur !== 'object') return undefined;
		if (Array.isArray(cur)) {
			cur = cur[Number(seg)];
		} else {
			cur = (cur as Record<string, unknown>)[seg];
		}
	}
	return cur;
}

function previewLeaf(v: unknown): string {
	if (typeof v === 'string') {
		const trimmed = v.length > 60 ? `${v.slice(0, 60)}…` : v;
		return `"${trimmed}"`;
	}
	return String(v);
}

function safeStringify(v: unknown): string {
	try {
		return JSON.stringify(v, null, 2);
	} catch {
		return String(v);
	}
}
