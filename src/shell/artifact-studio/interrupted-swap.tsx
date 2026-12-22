import { useState } from 'react';
import { toast } from '@/lib/toast';
import { errorText } from '@/lib/work-lists/words';
import { StudioNotice } from './studio-notice';
import type { useVersions } from './version-strip';
import { putBack } from './versions-swap';

/** Says so when a swap of versions broke off halfway, and puts it right. */
export function InterruptedSwap({ found }: { found: ReturnType<typeof useVersions> }) {
	const [busy, setBusy] = useState(false);
	const it = found.interrupted;
	if (!it) return null;
	const run = async () => {
		setBusy(true);
		try {
			const name = await putBack(
				it,
				found.versions.map((v) => v.name)
			);
			toast({ label: `It is back, as ${name}.` });
		} catch (e) {
			toast({ label: `Couldn’t put it back: ${errorText(e)}`, variant: 'error' });
		} finally {
			setBusy(false);
			found.refresh();
		}
	};
	return (
		<StudioNotice
			state="studio-swap-interrupted"
			actions={[
				{
					label: it.mainMissing ? `Put it back as ${it.mainName}` : 'Keep it as a version',
					run: () => void run(),
					disabled: busy,
					personOnly: true,
				},
			]}
		>
			A swap of versions was interrupted. The page that was in use is safe, but hidden.
		</StudioNotice>
	);
}
