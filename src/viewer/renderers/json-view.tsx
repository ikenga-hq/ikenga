// D-08 `renderers` — the JSON collapsible-tree renderer
// (designs/pane-chrome.html `RENDERERS` id absent today, added by WP-44 per
// the D-08 brief's "JSON (tree, collapsible)" cell). Distinct from
// `pen-view.tsx`'s split tree+detail (built for Pencil's frame-oriented
// documents) — this is a single inline nested tree, closer to the `.rjson`
// mock: every object/array row expands in place, primitives render on the
// same line as their key.

import { lazy, Suspense, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { EditableTextFrame } from '../editing/editable-text-frame';
import { type JsonProblem, jsonProblem, LongNumber, parseJson } from '../lib/json-problem';
import { WithText } from '../lib/with-text';

interface JsonViewProps {
	path: string;
	/** Show the Edit toggle (plans/file-editing); JSON is validated before
	 *  save. Defaults false so thumbnails and embeds stay read-only. */
	editable?: boolean;
	/** The pane this view lives in — scopes its editing session. */
	paneId?: string;
	line?: number;
	col?: number;
}

const CodeBody = lazy(() => import('./code-body').then((m) => ({ default: m.CodeBody })));

export function JsonView({ path, editable = false, paneId, line, col }: JsonViewProps) {
	if (editable) {
		return (
			<EditableTextFrame
				path={path}
				paneId={paneId}
				line={line}
				col={col}
				renderView={(text) => <JsonTree key={line} path={path} text={text} line={line} />}
			/>
		);
	}
	return (
		<WithText path={path}>
			{(text) => <JsonTree key={line} path={path} text={text} line={line} />}
		</WithText>
	);
}

/** The collapsible tree for a JSON document's text; the text itself where a line of it
 *  is asked for (from a search), and where it is no JSON. */
export function JsonTree({ path, text, line }: { path: string; text: string; line?: number }) {
	const [asText, setAsText] = useState(line !== undefined);
	const [at, setAt] = useState(line);
	const parsed = useMemo((): { value: unknown } | { problem: JsonProblem | null; settings: boolean } => {
		try {
			return { value: parseJson(text) };
		} catch {
			// Comments and a last comma are fine in many a settings file; only a tree has no
			// place for them.
			return { problem: jsonProblem(text), settings: jsonProblem(text, { relaxed: true }) === null };
		}
	}, [text]);

	if ('value' in parsed && !asText) {
		return (
			<div className="h-full overflow-auto px-2 py-2 font-mono text-xs">
				<JsonNode label={null} value={parsed.value} depth={0} />
			</div>
		);
	}
	const settings = 'settings' in parsed && parsed.settings;
	const problem = 'problem' in parsed && !settings ? parsed.problem : null;
	const quiet =
		'rounded-[var(--radius-sm)] text-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';
	return (
		<div className="flex h-full flex-col">
			<p
				role="status"
				className="flex shrink-0 flex-wrap items-baseline gap-x-3 border-b border-border bg-[var(--bg-surface)] px-4 py-1.5 text-[13px] text-foreground [overflow-wrap:anywhere]"
			>
				{'value' in parsed ? (
					<>
						Shown as text.
						<button type="button" className={quiet} onClick={() => setAsText(false)}>
							Show as a tree
						</button>
					</>
				) : (
					<>
						<span>
							Shown as text:{' '}
							{problem?.says ??
								(settings ? 'it has comments, or a comma after the last one' : 'it isn’t plain JSON')}
							.
						</span>
						{problem && (
							<button type="button" className={quiet} onClick={() => setAt(problem.line)}>
								Go to line {problem.line}
							</button>
						)}
					</>
				)}
			</p>
			<div className="min-h-0 flex-1">
				<Suspense fallback={null}>
					<CodeBody path={path} text={text} line={at} />
				</Suspense>
			</div>
		</div>
	);
}

// The `--syntax-*` tokens (@ikenga/tokens, both modes) — the same ones the
// locked design's `.rjson` mock uses: `.k` attribute, `.s` string, `.n`
// number, `.b` keyword (true/false/null), `.p` punctuation.
const PUNCT: React.CSSProperties = { color: 'var(--syntax-punctuation, var(--fg-muted))' };
const KEY_COLOR: React.CSSProperties = { color: 'var(--syntax-attribute)' };
const STRING_COLOR: React.CSSProperties = { color: 'var(--syntax-string)' };
const NUMBER_COLOR: React.CSSProperties = { color: 'var(--syntax-number)' };
const BOOL_COLOR: React.CSSProperties = { color: 'var(--syntax-keyword)' };

/** Entries of one list or object drawn at a time: a hundred thousand hold the window. */
const AT_ONCE = 500;

function JsonNode({
	label,
	value,
	depth,
}: {
	label: string | null;
	value: unknown;
	depth: number;
}) {
	const isArr = Array.isArray(value);
	const isObj =
		!isArr && value !== null && typeof value === 'object' && !(value instanceof LongNumber);
	const [open, setOpen] = useState(depth < 1);
	const [shown, setShown] = useState(AT_ONCE);

	if (!isArr && !isObj) {
		return (
			<div className="flex items-start gap-1 py-0.5" style={{ paddingLeft: depth * 14 }}>
				<span className="w-3 shrink-0" />
				{label !== null && (
					<>
						<span style={KEY_COLOR}>"{label}"</span>
						<span style={PUNCT}>:</span>
					</>
				)}
				<Leaf value={value} />
			</div>
		);
	}

	const entries: Array<[string, unknown]> = isArr
		? (value as unknown[]).map((v, i) => [String(i), v])
		: Object.entries(value as Record<string, unknown>);

	return (
		<div>
			<button
				type="button"
				onClick={() => setOpen((o) => !o)}
				className="flex w-full items-start gap-1 rounded py-0.5 text-left hover:bg-muted/50"
				style={{ paddingLeft: depth * 14 }}
				aria-expanded={open}
			>
				{open ? (
					<ChevronDown className="mt-0.5 h-3 w-3 shrink-0" />
				) : (
					<ChevronRight className="mt-0.5 h-3 w-3 shrink-0" />
				)}
				{label !== null && (
					<>
						<span style={KEY_COLOR}>"{label}"</span>
						<span style={PUNCT}>:</span>
					</>
				)}
				<span style={PUNCT}>
					{isArr ? `[${entries.length}]` : `{${entries.length}}`}
				</span>
			</button>
			{open &&
				entries
					.slice(0, shown)
					.map(([k, v]) => <JsonNode key={k} label={k} value={v} depth={depth + 1} />)}
			{open && shown < entries.length && (
				<button
					type="button"
					className="rounded-[var(--radius-sm)] py-0.5 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
					style={{ marginLeft: (depth + 1) * 14 + 16 }}
					onClick={() => setShown((n) => n + AT_ONCE)}
				>
					Show {Math.min(AT_ONCE, entries.length - shown).toLocaleString()} more of{' '}
					{entries.length.toLocaleString()}
				</button>
			)}
		</div>
	);
}

function Leaf({ value }: { value: unknown }) {
	if (value === null) return <span style={BOOL_COLOR}>null</span>;
	if (typeof value === 'string') return <span style={STRING_COLOR}>"{value}"</span>;
	if (typeof value === 'number') return <span style={NUMBER_COLOR}>{value}</span>;
	if (value instanceof LongNumber) return <span style={NUMBER_COLOR}>{value.text}</span>;
	if (typeof value === 'boolean') return <span style={BOOL_COLOR}>{String(value)}</span>;
	return <span>{String(value)}</span>;
}
