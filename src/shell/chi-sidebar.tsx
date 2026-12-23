// The sidebar in Chi: this project's sessions, by urgency.

import { SeatRail } from './companion/seat-rail';
import { useSeatRoster } from './companion/seat-roster';

export function ChiSidebar() {
	return <SeatRail roster={useSeatRoster()} />;
}
