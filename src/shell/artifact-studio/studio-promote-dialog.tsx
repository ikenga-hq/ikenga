// "Split into files": the page's styles, script, example data and details as
// files of their own in a new folder, with an `index.html` that refers to them.

import type { ArtifactManifest } from '@ikenga/contract/artifact';
import { useCallback, useMemo, useState } from 'react';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { PanelButton } from '@/components/ui/panel-button';
import { splitPath } from '@/lib/paths/spelling';
import { fsWriteNew } from '@/lib/tauri-cmd';
import { toast } from '@/lib/toast';
import { errorText } from '@/lib/work-lists/words';
import { FIELD } from '@/shell/work-lists/page';

interface StudioPromoteDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	path: string;
	source: string;
	manifest: ArtifactManifest | null;
}

interface PromoteOptions {
	splitCss: boolean;
	splitJsx: boolean;
	extractMockData: boolean;
}

const DEFAULT_OPTIONS: PromoteOptions = {
	splitCss: true,
	splitJsx: true,
	extractMockData: true,
};

export function StudioPromoteDialog({
	open,
	onOpenChange,
	path,
	source,
	manifest,
}: StudioPromoteDialogProps) {
	const defaultFolderName = useMemo(() => manifest?.id ?? deriveFolderName(path), [manifest, path]);
	const [folderName, setFolderName] = useState(defaultFolderName);
	const [options, setOptions] = useState<PromoteOptions>(DEFAULT_OPTIONS);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const update = useCallback((patch: Partial<PromoteOptions>) => {
		setOptions((o) => ({ ...o, ...patch }));
	}, []);

	const handlePromote = useCallback(async () => {
		setBusy(true);
		setError(null);
		try {
			const result = promoteToFolder({ source, options, manifest });
			const { dir, sep } = splitPath(path);
			const file = (name: string, text: string | null) =>
				text === null
					? null
					: fsWriteNew(
							`${dir}${sep}${folderName.trim()}${sep}${name}`,
							new TextEncoder().encode(text)
						);
			// The page first: if the folder has one already, nothing is written.
			await file('index.html', result.html);
			await Promise.all([
				file('manifest.json', result.manifestJson),
				file(`assets${sep}styles.css`, result.stylesCss),
				file(`assets${sep}app.jsx`, result.appJsx),
				file(`assets${sep}mock.json`, result.mockJson),
			]);
			toast({ label: `Made the folder ${folderName.trim()}. This page is unchanged.` });
			onOpenChange(false);
		} catch (e) {
			const why = errorText(e);
			setError(
				why.includes('already exists')
					? `${why}. Nothing there was replaced. Choose another folder name.`
					: why
			);
		} finally {
			setBusy(false);
		}
	}, [path, folderName, source, options, manifest, onOpenChange]);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-md">
				<DialogHeader>
					<DialogTitle>Split into files</DialogTitle>
					<DialogDescription>
						Makes a folder beside this page, with its parts as separate files. The page itself stays
						as it is.
					</DialogDescription>
				</DialogHeader>
				<div className="flex flex-col gap-3 text-[13px]">
					<label className="flex flex-col gap-1">
						<span className="text-xs text-muted-foreground">Folder name</span>
						<input
							value={folderName}
							onChange={(e) => setFolderName(e.target.value)}
							placeholder="my-page"
							className={`${FIELD} h-8`}
						/>
					</label>
					<OptionRow
						label="Styles, into assets/styles.css"
						checked={options.splitCss}
						onChange={(v) => update({ splitCss: v })}
					/>
					<OptionRow
						label="Script, into assets/app.jsx"
						checked={options.splitJsx}
						onChange={(v) => update({ splitJsx: v })}
					/>
					<OptionRow
						label="Example data, into assets/mock.json"
						checked={options.extractMockData}
						onChange={(v) => update({ extractMockData: v })}
					/>
					{error && (
						<p role="alert" className="text-[var(--danger-text)] [overflow-wrap:anywhere]">
							{error}
						</p>
					)}
				</div>
				<DialogFooter>
					<PanelButton kind="quiet" onClick={() => onOpenChange(false)} disabled={busy}>
						Cancel
					</PanelButton>
					<PanelButton
						kind="primary"
						onClick={() => void handlePromote()}
						disabled={busy || !folderName.trim() || /[\\/]/.test(folderName)}
					>
						{busy ? 'Splitting…' : 'Split'}
					</PanelButton>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function OptionRow({
	label,
	checked,
	onChange,
}: {
	label: string;
	checked: boolean;
	onChange: (v: boolean) => void;
}) {
	return (
		<label className="flex items-center gap-2">
			<input
				type="checkbox"
				className="h-4 w-4 accent-[var(--primary)]"
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
			/>
			{label}
		</label>
	);
}

// ---------- Pure split logic ----------

interface PromoteResult {
	html: string;
	manifestJson: string;
	stylesCss: string | null;
	appJsx: string | null;
	mockJson: string | null;
}

interface PromoteInput {
	source: string;
	options: PromoteOptions;
	manifest: ArtifactManifest | null;
}

const STYLE_BLOCK_RE = /<style[^>]*>([\s\S]*?)<\/style>/gi;
const BABEL_BLOCK_RE =
	/<script\s+[^>]*?type\s*=\s*["']text\/babel["'][^>]*?>([\s\S]*?)<\/script>/gi;
const MOCK_BLOCK_RE =
	/<script\s+[^>]*?\bid\s*=\s*["']ikenga-mock-data["'][^>]*?>([\s\S]*?)<\/script>/i;
const MANIFEST_BLOCK_RE =
	/<script\s+[^>]*?\bid\s*=\s*["']ikenga-manifest["'][^>]*?>([\s\S]*?)<\/script>/i;

/** Pure transform. Exported for unit tests. */
export function promoteToFolder({ source, options, manifest }: PromoteInput): PromoteResult {
	let html = source;
	let stylesCss: string | null = null;
	let appJsx: string | null = null;
	let mockJson: string | null = null;

	if (options.splitCss) {
		const collected: string[] = [];
		html = html.replace(STYLE_BLOCK_RE, (_match, body) => {
			collected.push(String(body).trim());
			return '';
		});
		if (collected.length > 0) {
			stylesCss = collected.join('\n\n');
			html = injectIntoHead(html, '\n\t<link rel="stylesheet" href="assets/styles.css">');
		}
	}

	if (options.splitJsx) {
		const collected: string[] = [];
		html = html.replace(BABEL_BLOCK_RE, (_match, body) => {
			collected.push(String(body).trim());
			return '';
		});
		if (collected.length > 0) {
			appJsx = collected.join('\n\n');
			html = injectBeforeBodyClose(
				html,
				'\n\t<script type="text/babel" src="assets/app.jsx"></script>'
			);
		}
	}

	if (options.extractMockData) {
		const match = MOCK_BLOCK_RE.exec(html);
		if (match) {
			mockJson = match[1].trim();
			html = html.replace(
				MOCK_BLOCK_RE,
				'<script type="application/json" id="ikenga-mock-data" src="assets/mock.json"></script>'
			);
		}
	}

	// Strip the inline manifest tag — folder mode puts the manifest in
	// manifest.json next to index.html. The bridge prefers manifest.json
	// when it sees a folder structure.
	html = html.replace(MANIFEST_BLOCK_RE, '');
	const manifestForFolder = manifest ? folderModeManifest(manifest) : MIN_MANIFEST_TEMPLATE;
	const manifestJson = JSON.stringify(manifestForFolder, null, 2);

	return { html: html.trimStart(), manifestJson, stylesCss, appJsx, mockJson };
}

const MIN_MANIFEST_TEMPLATE = {
	format: 'ikenga-artifact' as const,
	formatVersion: '0.1',
	id: 'promoted-artifact',
	name: 'Promoted Artifact',
	version: '0.1.0',
	entry: 'index.html',
	dataSources: {},
	fallback: { mode: 'mock' as const, data: 'assets/mock.json' },
};

/** Folder-mode manifest is the same shape, but `entry` is set and (if mock
 *  data was extracted) `fallback.data` points to the JSON file rather than
 *  the inline script tag id. */
function folderModeManifest(manifest: ArtifactManifest): ArtifactManifest {
	const next: ArtifactManifest = { ...manifest, entry: 'index.html' };
	if (next.fallback?.mode === 'mock' && next.fallback.dataTag && !next.fallback.data) {
		next.fallback = { mode: 'mock', data: 'assets/mock.json' };
	}
	return next;
}

function injectIntoHead(html: string, frag: string): string {
	if (/<head[^>]*>/i.test(html)) {
		return html.replace(/(<head[^>]*>)/i, (m) => `${m}${frag}`);
	}
	return frag + html;
}

function injectBeforeBodyClose(html: string, frag: string): string {
	if (/<\/body\s*>/i.test(html)) {
		return html.replace(/<\/body\s*>/i, (m) => `${frag}\n${m}`);
	}
	return html + frag;
}

function deriveFolderName(path: string): string {
	const { name } = splitPath(path);
	return name.replace(/\.[^.]+$/, '').toLowerCase();
}
