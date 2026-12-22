// The old page for one kind: the gallery with that filter on.

import { createFileRoute, redirect } from '@tanstack/react-router';

export const Route = createFileRoute('/artifacts/by-kind/$kind')({
	beforeLoad: ({ params }) => {
		throw redirect({ to: '/artifacts/home', search: { kind: params.kind } });
	},
});
