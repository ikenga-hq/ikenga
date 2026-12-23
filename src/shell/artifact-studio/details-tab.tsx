import type { ArtifactManifest } from '@ikenga/contract/artifact';
import { splitPath } from '@/lib/paths/spelling';
import { onDay, sizeText } from '@/lib/work-lists/words';
import { Facts } from '@/shell/work-lists/page';
import { useLastChangedBy } from './last-changed-by';
import { KeptCopy } from './kept-copy';
import { usePlaceOf } from './page-place';
import { StudioManifestEditor } from './studio-manifest-editor';
import type { VersionEntry } from './version-strip';

const Code = ({ text }: { text: string }) => <span className="font-mono text-xs">{text}</span>;

export function DetailsTab({
	path,
	mainPath,
	file,
	now,
	manifest,
	mayNotEdit,
	onChange,
}: {
	path: string;
	/** The page of its family that is in use. */
	mainPath: string;
	/** As its folder lists it; `undefined` until read. */
	file: VersionEntry | undefined;
	now: number;
	manifest: ArtifactManifest | null;
	mayNotEdit: string | null;
	onChange: (next: ArtifactManifest) => void;
}) {
	const { dir, name } = splitPath(path);
	const mainPlace = usePlaceOf(mainPath);
	const lastBy = useLastChangedBy(path);
	const listed = file && file.modifiedMs > 0 ? file : null;
	return (
		<div className="flex h-full flex-col gap-5 overflow-y-auto p-4">
			<Facts
				rows={[
					['Last changed by', lastBy],
					['File', <Code key="n" text={name} />],
					['Folder', <Code key="f" text={dir} />],
					['Size', listed ? sizeText(listed.size) : 'Not known'],
					['Changed', listed ? onDay(listed.modifiedMs, now) : 'Not known'],
				]}
			/>
			<KeptCopy place={mainPlace} now={now} />
			<StudioManifestEditor manifest={manifest} mayNotEdit={mayNotEdit} onChange={onChange} />
		</div>
	);
}
