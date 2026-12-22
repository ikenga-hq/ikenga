import type { ArtifactManifest } from '@ikenga/contract/artifact';
import { splitPath } from '@/lib/paths/spelling';
import { onDay, sizeText } from '@/lib/work-lists/words';
import { Facts } from '@/shell/work-lists/page';
import { StudioManifestEditor } from './studio-manifest-editor';
import type { VersionEntry } from './version-strip';

const Code = ({ text }: { text: string }) => <span className="font-mono text-xs">{text}</span>;

export function DetailsTab({
	path,
	file,
	now,
	manifest,
	mayNotEdit,
	onChange,
}: {
	path: string;
	/** As its folder lists it; `undefined` until read. */
	file: VersionEntry | undefined;
	now: number;
	manifest: ArtifactManifest | null;
	mayNotEdit: string | null;
	onChange: (next: ArtifactManifest) => void;
}) {
	const { dir, name } = splitPath(path);
	const listed = file && file.modifiedMs > 0 ? file : null;
	return (
		<div className="flex h-full flex-col gap-5 overflow-y-auto p-4">
			<Facts
				rows={[
					['Made by', madeBy()],
					['File', <Code key="n" text={name} />],
					['Folder', <Code key="f" text={dir} />],
					['Size', listed ? sizeText(listed.size) : 'Not known'],
					['Changed', listed ? onDay(listed.modifiedMs, now) : 'Not known'],
				]}
			/>
			<StudioManifestEditor manifest={manifest} mayNotEdit={mayNotEdit} onChange={onChange} />
		</div>
	);
}

/** Who made this page. Nothing records it yet; when something does, this is the
 *  one place that says it. */
function madeBy(): string {
	return 'Not recorded';
}
