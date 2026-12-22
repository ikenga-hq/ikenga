import { createFileRoute } from '@tanstack/react-router';

import { FirstRun } from '@/shell/onboarding/first-run';

export const Route = createFileRoute('/onboarding/')({ component: FirstRun });
