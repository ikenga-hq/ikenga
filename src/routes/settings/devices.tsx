import { createFileRoute } from '@tanstack/react-router';

import { DevicesTab } from '@/shell/people/devices';

// Paired devices, pairing, and how this computer is reached (G-ACCESS §3).
export const Route = createFileRoute('/settings/devices')({
	component: DevicesTab,
});
