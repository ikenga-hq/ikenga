import { createFileRoute } from '@tanstack/react-router';
import { OutboundDeepLink } from '@/shell/outbox-deeplink';

export const Route = createFileRoute('/outbox/newsletter')({
	component: () => <OutboundDeepLink view="newsletter" title="Outbox: newsletter" />,
});
