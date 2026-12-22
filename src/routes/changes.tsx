// /changes — what changed in the active project's folder: tick, commit, revert.

import { createFileRoute } from '@tanstack/react-router';
import { Changes } from '@/shell/changes/changes';

export const Route = createFileRoute('/changes')({ component: Changes });
