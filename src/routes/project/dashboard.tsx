// /project/dashboard — the project's Home, the same page as `/`. Opened on
// project switch and via ⌘1 / `iyke go /project/dashboard`.

import { createFileRoute } from '@tanstack/react-router';
import { Home } from '@/shell/home/home';

export const Route = createFileRoute('/project/dashboard')({
	component: () => <Home />,
});
