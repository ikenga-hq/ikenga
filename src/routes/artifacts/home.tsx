import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { Gallery } from '@/shell/gallery/gallery';

function ArtifactsRoute() {
	const { kind } = Route.useSearch();
	return <Gallery key={kind} kind={kind} />;
}

export const Route = createFileRoute('/artifacts/home')({
	component: ArtifactsRoute,
	// `?kind=dashboard`: open with that filter on.
	validateSearch: z.object({ kind: z.string().optional().catch(undefined) }),
});
