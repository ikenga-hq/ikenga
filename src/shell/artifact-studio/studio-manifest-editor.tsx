// Form-based editor for the artifact manifest.
//
// The form maps directly onto the Zod schema in
// `@ikenga/contract/artifact`. Common scalar fields get dedicated inputs;
// nested unions (`dataSources`, `fallback`, `capabilities`, `requires`)
// drop down to a raw-JSON sub-editor in v0 — those shapes are complex
// enough that a discriminated-union form is its own project. Future:
// generate the nested forms from the Zod schema once we know what's
// actually painful in practice.
//
// `onChange` fires for every keystroke. The parent (`studio-pane.tsx`)
// re-serialises the manifest into the HTML source and updates state; we
// don't write directly to disk here. Live Zod validation surfaces a
// banner at the top — invalid drafts still propagate so the user can
// keep typing.

import { type ArtifactManifest, ArtifactManifestSchema } from '@ikenga/contract/artifact';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { FIELD } from '@/shell/work-lists/page';

interface StudioManifestEditorProps {
	manifest: ArtifactManifest | null;
	/** Why it can't be changed here, or null. */
	mayNotEdit: string | null;
	onChange: (next: ArtifactManifest) => void;
}

export function StudioManifestEditor({
	manifest,
	mayNotEdit,
	onChange,
}: StudioManifestEditorProps) {
	// Hooks are unconditional — the empty-state render path branches *after*
	// hooks settle so React's call order stays stable across re-renders.
	const validation = useMemo(
		() => (manifest ? ArtifactManifestSchema.safeParse(manifest) : null),
		[manifest]
	);

	const update = useCallback(
		(patch: Partial<ArtifactManifest>) => {
			if (!manifest) return;
			onChange({ ...manifest, ...patch });
		},
		[manifest, onChange]
	);

	const updatePin = useCallback(
		(patch: Partial<NonNullable<ArtifactManifest['pin']>>) => {
			if (!manifest) return;
			const next = { ...(manifest.pin ?? { suggested: false }), ...patch };
			onChange({ ...manifest, pin: next });
		},
		[manifest, onChange]
	);

	const updateNotes = useCallback(
		(patch: Partial<NonNullable<ArtifactManifest['notes']>>) => {
			if (!manifest) return;
			const next = { ...(manifest.notes ?? { enabled: true }), ...patch };
			onChange({ ...manifest, notes: next });
		},
		[manifest, onChange]
	);

	if (!manifest || !validation) {
		return (
			<p className="text-[13px] text-muted-foreground">
				This page doesn’t describe itself. An agent can add its details: a script tag in the page
				with the id <code className="font-mono text-xs">ikenga-manifest</code>.
			</p>
		);
	}

	const text = (
		label: string,
		value: string | undefined,
		set: (v: string) => void,
		more: { hint?: string; placeholder?: string } = {}
	) => (
		<Field label={label} hint={more.hint}>
			<input
				className={`${FIELD} h-8`}
				value={value ?? ''}
				placeholder={more.placeholder}
				onChange={(e) => set(e.target.value)}
			/>
		</Field>
	);
	return (
		<fieldset
			disabled={mayNotEdit !== null}
			title={mayNotEdit ?? undefined}
			className="flex min-w-0 flex-col gap-5"
		>
			<legend className="sr-only">What the page says about itself</legend>
			{!validation.success && (
				<Problems
					problems={validation.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)}
				/>
			)}
			<Section title="What the page says about itself">
				{text('Name', manifest.name, (v) => update({ name: v }))}
				<Field label="Description">
					<textarea
						rows={3}
						className={`${FIELD} resize-y py-2`}
						value={manifest.description ?? ''}
						onChange={(e) => update({ description: e.target.value })}
					/>
				</Field>
				{text('Author', manifest.author, (v) => update({ author: v }))}
				{text('Version', manifest.version, (v) => update({ version: v }))}
				{text('License', manifest.license, (v) => update({ license: v }))}
				{text('Icon', manifest.icon?.lucide, (v) => update({ icon: { lucide: v || undefined } }), {
					hint: 'A Lucide icon name',
					placeholder: 'bar-chart-2',
				})}
				{text('Id', manifest.id, (v) => update({ id: v }), {
					hint: 'Small letters, numbers and dashes. Pins find the page by it.',
				})}
			</Section>
			<Section title="In the sidebar">
				<Check
					label="Suggest pinning it"
					checked={manifest.pin?.suggested ?? false}
					onChange={(v) => updatePin({ suggested: v })}
				/>
				{text('Section', manifest.pin?.section, (v) => updatePin({ section: v || undefined }))}
				{text('Label', manifest.pin?.label, (v) => updatePin({ label: v || undefined }))}
				{text('Icon', manifest.pin?.icon?.lucide, (v) =>
					updatePin({ icon: { lucide: v || undefined } })
				)}
			</Section>
			<Section title="Data and permissions" hint="As JSON">
				<Check
					label="The page can send notes"
					checked={manifest.notes?.enabled ?? true}
					onChange={(v) => updateNotes({ enabled: v })}
				/>
				<RawJsonEditor
					// An agent can change it too: then this starts from theirs.
					key={JSON.stringify([
						manifest.dataSources,
						manifest.fallback,
						manifest.capabilities,
						manifest.requires,
					])}
					value={{
						dataSources: manifest.dataSources,
						fallback: manifest.fallback,
						capabilities: manifest.capabilities,
						requires: manifest.requires,
					}}
					onValid={(parsed) => onChange({ ...manifest, ...parsed })}
				/>
			</Section>
		</fieldset>
	);
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
	return (
		<section className="flex min-w-0 flex-col gap-3 border-t border-border-soft pt-4">
			<div className="flex items-baseline justify-between gap-2">
				<h3 className="text-sm font-semibold text-foreground">{title}</h3>
				{hint && <span className="text-xs text-muted-foreground">{hint}</span>}
			</div>
			{children}
		</section>
	);
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
	return (
		// biome-ignore lint/a11y/noLabelWithoutControl: the control is the child
		<label className="flex min-w-0 flex-col gap-1">
			<span className="text-xs text-muted-foreground">{label}</span>
			{children}
			{hint && <span className="text-xs text-muted-foreground">{hint}</span>}
		</label>
	);
}

function Check({
	label,
	checked,
	onChange,
}: {
	label: string;
	checked: boolean;
	onChange: (v: boolean) => void;
}) {
	return (
		<label className="flex items-center gap-2 text-[13px] text-foreground">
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

function Problems({ problems }: { problems: string[] }) {
	const most = 4;
	return (
		<div role="status" className="flex flex-col gap-0.5 text-xs text-[var(--danger-text)]">
			<p>Some details aren’t valid yet:</p>
			{problems.slice(0, most).map((p) => (
				<span key={p} className="font-mono">
					{p}
				</span>
			))}
			{problems.length > most && <span>and {problems.length - most} more</span>}
		</div>
	);
}

interface RawJsonEditorProps<T> {
	value: T;
	onValid: (parsed: T) => void;
}

function RawJsonEditor<T>({ value, onValid }: RawJsonEditorProps<T>) {
	// Local-only draft so the user can leave it in a half-typed state without
	// the parent re-serialising every keystroke as broken JSON. We only push
	// up when JSON.parse succeeds.
	const [first] = useState(() => JSON.stringify(value, null, 2));
	const [draft, setDraft] = useState(first);
	const [error, setError] = useState<string | null>(null);

	const onBlur = useCallback(() => {
		// Only passing through changes nothing.
		if (draft === first) return;
		try {
			const parsed = JSON.parse(draft);
			setError(null);
			onValid(parsed as T);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, [draft, first, onValid]);

	return (
		<div className="flex flex-col gap-1">
			<textarea
				aria-label="Data and permissions, as JSON"
				value={draft}
				onChange={(e) => setDraft(e.target.value)}
				onBlur={onBlur}
				spellCheck={false}
				className={`${FIELD} min-h-40 resize-y py-2 font-mono text-xs leading-relaxed`}
			/>
			{error && (
				<span role="alert" className="text-xs text-[var(--danger-text)]">
					Not used, as it isn’t valid JSON: {error}
				</span>
			)}
		</div>
	);
}
