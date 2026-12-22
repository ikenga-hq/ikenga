import { type Ref, useId, useState } from 'react';

import { copyText } from '@/lib/clipboard';
import { PanelButton } from '@/components/ui/panel-button';

import { FIELD, FIELD_ERROR, LABEL } from './parts';

/** A link that is shown once, with a button that copies it. */
export function CopyLink({
	label,
	url,
	ref,
}: {
	label: string;
	url: string;
	ref?: Ref<HTMLButtonElement>;
}) {
	const id = useId();
	const [copied, setCopied] = useState<boolean | null>(null);
	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={id} className={LABEL}>
				{label}
			</label>
			<div className="flex gap-2">
				<input
					id={id}
					readOnly
					value={url}
					onFocus={(e) => e.currentTarget.select()}
					className={`${FIELD} min-w-0 flex-1`}
				/>
				<PanelButton ref={ref} kind="primary" onClick={async () => setCopied(await copyText(url))}>
					{copied ? 'Copied' : 'Copy link'}
				</PanelButton>
			</div>
			<p role="status" className="sr-only">
				{copied ? 'Copied.' : ''}
			</p>
			{copied === false && (
				<p role="alert" className={FIELD_ERROR}>
					Couldn’t copy it. Select the link and copy it yourself.
				</p>
			)}
		</div>
	);
}
