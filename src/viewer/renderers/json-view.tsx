// D-08 `renderers` — the JSON collapsible-tree renderer
// (designs/pane-chrome.html `RENDERERS` id absent today, added by WP-44 per
// the D-08 brief's "JSON (tree, collapsible)" cell). Distinct from
// `pen-view.tsx`'s split tree+detail (built for Pencil's frame-oriented
// documents) — this is a single inline nested tree, closer to the `.rjson`
// mock: every object/array row expands in place, primitives render on the
// same line as their key.

import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, ChevronDown, ChevronRight } from 'lucide-react';
import { ErrorState, LoadingState } from '@/components/states';
import { readViewerFile } from '../lib/read-file';
import { CannotPreviewPlate } from '../chrome/cannot-preview-plate';
import { isPreviewTooLarge } from '../lib/preview-cap';
import { EditableTextFrame } from '../editing/editable-text-frame';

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

type LoadState =
	| { kind: 'loading' }
	| { kind: 'ready'; text: string }
	| { kind: 'error'; message: string };

export function JsonView({ path, editable = false, paneId, line, col }: JsonViewProps) {
	if (editable) {
		return (
			<EditableTextFrame
				path={path}
				paneId={paneId}
				line={line}
				col={col}
				renderView={(text) => <JsonTree text={text} />}
			/>
		);
	}
	return <JsonReadOnly path={path} />;
}

function JsonReadOnly({ path }: { path: string }) {
	const [state, setState] = useState<LoadState>({ kind: 'loading' });

	useEffect(() => {
		let cancelled = false;
		setState({ kind: 'loading' });
		readViewerFile(path)
			.then((res) => {
				if (cancelled) return;
				const text = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(res.bytes));
				setState({ kind: 'ready', text });
			})
			.catch((err) => {
				if (cancelled) return;
				setState({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
			});
		return () => {
			cancelled = true;
		};
	}, [path]);

	if (state.kind === 'loading') {
		return <LoadingState data-state="loading" fill heading="Loading…" />;
	}
	if (state.kind === 'error') {
		if (isPreviewTooLarge(state.message)) {
			return <CannotPreviewPlate path={path} message={state.message} />;
		}
		return <JsonParseError message={state.message} />;
	}
	return <JsonTree text={state.text} />;
}

/** The collapsible tree for a JSON document's text. */
export function JsonTree({ text }: { text: string }) {
	const parsed = useMemo((): { ok: true; value: unknown } | { ok: false; message: string } => {
		try {
			return { ok: true, value: JSON.parse(text) };
		} catch (err) {
			return { ok: false, message: err instanceof Error ? err.message : String(err) };
		}
	}, [text]);

	if (!parsed.ok) return <JsonParseError message={parsed.message} />;
	return (
		<div className="h-full overflow-auto px-2 py-2 font-mono text-xs">
			<JsonNode label={null} value={parsed.value} depth={0} />
		</div>
	);
}

function JsonParseError({ message }: { message: string }) {
	return (
		<ErrorState
			data-state="error"
			fill
			icon={AlertCircle}
			heading="Couldn't parse this file as JSON"
			body={<span className="break-all">{message}</span>}
		/>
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
	const isObj = !isArr && value !== null && typeof value === 'object';
	const [open, setOpen] = useState(depth < 1);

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
				entries.map(([k, v]) => <JsonNode key={k} label={k} value={v} depth={depth + 1} />)}
		</div>
	);
}

function Leaf({ value }: { value: unknown }) {
	if (value === null) return <span style={BOOL_COLOR}>null</span>;
	if (typeof value === 'string') return <span style={STRING_COLOR}>"{value}"</span>;
	if (typeof value === 'number') return <span style={NUMBER_COLOR}>{value}</span>;
	if (typeof value === 'boolean') return <span style={BOOL_COLOR}>{String(value)}</span>;
	return <span>{String(value)}</span>;
}
