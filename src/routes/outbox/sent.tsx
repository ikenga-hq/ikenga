import { createFileRoute } from '@tanstack/react-router';
import { OutboundDeepLink } from '@/shell/outbox-deeplink';

export const Route = createFileRoute('/outbox/sent')({
	component: () => <OutboundDeepLink view="sent" title="Outbox: sent" />,
});
