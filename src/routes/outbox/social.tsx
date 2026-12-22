import { createFileRoute } from '@tanstack/react-router';
import { OutboundDeepLink } from '@/shell/outbox-deeplink';

export const Route = createFileRoute('/outbox/social')({
	component: () => <OutboundDeepLink view="social" title="Outbox: social" />,
});
