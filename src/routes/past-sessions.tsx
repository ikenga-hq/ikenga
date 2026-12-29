// /past-sessions — every session Claude Code keeps a record of, and Ikenga's own conversations.

import { createFileRoute } from '@tanstack/react-router';
import { PastSessions } from '@/shell/past-sessions/past-sessions';

export const Route = createFileRoute('/past-sessions')({ component: PastSessions });
