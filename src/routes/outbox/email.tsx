import { createFileRoute } from '@tanstack/react-router';
import { OutboundDeepLink } from '@/shell/outbox-deeplink';

export const Route = createFileRoute('/outbox/email')({
	component: () => <OutboundDeepLink view="email" title="Outbox: email" />,
});
