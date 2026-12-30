// The projects of people who left that you are asked to take over. Nothing is
// copied before you say yes, and only you can: these buttons do nothing for an
// agent or a package.

import { Folder } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { PanelButton } from '@/components/ui/panel-button';
import {
	accessPeopleOfferAnswer,
	accessPeopleOffers,
	type ProjectOffer,
	parseAccessError,
} from '@/lib/access/client';
import { personOnly } from '@/lib/person-only';
import { useNow } from '@/lib/use-now';
import { SettingsCard } from '@/shell/settings/section';

import { copiedWords } from './leaving-projects';
import { FIELD_ERROR, LoadFailed, notDone, PersonRow } from './parts';
import { openOwnProject } from './shared-with-you';
import { useLoaded } from './use-loaded';
import { ago } from './when';

function words(o: ProjectOffer, now: number): string {
	switch (o.state) {
		case 'offered':
			return `It was ${o.from}’s, who no longer has access. ${o.offeredBy} asked you ${ago(o.offeredAt, now)} to go on with it. You get a copy of all of it, and whoever works in it stays in it.`;
		case 'copying':
			return `On its way to you. ${copiedWords(o)}. You can close this page.`;
		case 'done':
			return `Yours now, with what was in it when ${o.from} left.`;
	}
}

/** Nothing offered, no section. Couldn't read it: it says so. */
export function OffersToYou() {
	const now = useNow(30_000);
	const [copying, setCopying] = useState(false);
	const list = useLoaded('offers', accessPeopleOffers, copying ? 1_500 : 60_000);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<{ id: string; text: string } | null>(null);
	const [said, setSaid] = useState('');
	const offers = list.data?.offers ?? [];
	const moving = offers.some((o) => o.state === 'copying');
	useEffect(() => setCopying(moving), [moving]);

	// One that was on its way and is gone never arrived.
	const coming = useRef<ProjectOffer[]>([]);
	useEffect(() => {
		if (!list.data) return;
		const lost = coming.current.find((c) => !list.data?.offers.some((o) => o.id === c.id));
		if (lost)
			setSaid(
				`${lost.name} couldn’t be copied, so it isn’t yours. ${lost.offeredBy} sees why, and can offer it again.`
			);
		coming.current = list.data.offers.filter((o) => o.state === 'copying');
	}, [list.data]);

	if (!list.error && offers.length === 0 && !said) return null;

	const answer = async (o: ProjectOffer, take: boolean) => {
		setBusy(true);
		setError(null);
		setSaid('');
		try {
			const next = await accessPeopleOfferAnswer(o.id, take);
			list.patch(() => next);
			if (!take) setSaid(`You said no to ${o.name}. ${o.offeredBy} sees that.`);
		} catch (e) {
			setError({ id: o.id, text: notDone('Nothing was changed.', parseAccessError(e)) });
			void list.reload();
		} finally {
			setBusy(false);
		}
	};
	const off = busy || list.error !== null;
	return (
		<div data-state="offers-to-you">
			<SettingsCard title="Offered to you" flush={offers.length === 0 && !said}>
				<LoadFailed what="what is offered to you" list={list} />
				{offers.map((o) => (
					<PersonRow
						key={o.id}
						data-offer={o.state}
						mark={<Folder aria-hidden className="h-4 w-4 text-muted-foreground" />}
						title={o.name}
						action={
							o.state === 'offered' ? (
								<>
									<PanelButton
										{...personOnly}
										kind="quiet"
										disabled={off}
										aria-label={`${o.name}: no, thanks`}
										onClick={() => void answer(o, false)}
									>
										No, thanks
									</PanelButton>
									<PanelButton
										{...personOnly}
										kind="outline"
										disabled={off}
										aria-label={`${o.name}: take it over`}
										onClick={() => void answer(o, true)}
									>
										Take it over
									</PanelButton>
								</>
							) : (
								o.projectId && (
									<PanelButton
										kind="outline"
										aria-label={`Open ${o.name}`}
										onClick={() => void openOwnProject(o.projectId!)}
									>
										Open
									</PanelButton>
								)
							)
						}
					>
						{words(o, now)}
						{error?.id === o.id && (
							<p role="alert" className={FIELD_ERROR}>
								{error.text}
							</p>
						)}
					</PersonRow>
				))}
				<p role="status" className="m-0 px-4 py-3 text-[13px] text-foreground empty:hidden">
					{said}
				</p>
			</SettingsCard>
		</div>
	);
}
