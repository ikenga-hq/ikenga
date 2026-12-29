import { createFileRoute, useSearch } from '@tanstack/react-router';
import { z } from 'zod';
import { useServices } from '@/lib/queries/services';
import { isBrowserHost } from '@/lib/transport';
import { AgentPage } from '@/shell/agents/page';
import { GithubPage } from '@/shell/services/page';

import { KNOWN, OTHER } from './-components/access-model';
import { AccessPage } from './-components/access-page';

const SERVICES = [...KNOWN.map((s) => s.id), OTHER];

// What people, agents and packages can use, and when keys were used.
// `?service=github` opens one service, and `?agent=<id>` one agent.
export const Route = createFileRoute('/settings/access')({
	validateSearch: z.object({
		service: z
			.string()
			.refine((id) => SERVICES.includes(id))
			.optional()
			.catch(undefined),
		agent: z.string().min(1).max(256).optional().catch(undefined),
	}),
	component: Access,
});

function Access() {
	const { service, agent } = useSearch({
		strict: false,
		select: (s) => ({ service: s.service, agent: s.agent }),
	});
	if (agent) return <AgentPage key={agent} id={agent} />;
	if (service === 'github') return <Github />;
	return <AccessPage key={service} service={service} />;
}

/** Given person by person and agent by agent, where a server can do that. */
function Github() {
	const { data } = useServices();
	const shared = isBrowserHost() && data?.available !== false;
	return shared ? <GithubPage /> : <AccessPage service="github" />;
}
