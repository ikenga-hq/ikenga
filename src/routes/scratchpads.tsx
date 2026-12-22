import { createFileRoute } from '@tanstack/react-router';
import { ScratchpadsPage } from '@/shell/scratchpads/scratchpads-page';

export const Route = createFileRoute('/scratchpads')({ component: ScratchpadsPage });
