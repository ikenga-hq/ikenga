// What this viewer may do here. On the desktop: everything. In a browser the
// server decides, and a control it would refuse says so instead of failing.

import { useQuery } from '@tanstack/react-query';
import { accessStatus, disabledReason } from '@/lib/access/client';
import { isRemoteWebSession } from '@/lib/tauri-cmd';

export function useMayNot(): (cmd: string) => string | null {
	const remote = isRemoteWebSession();
	const { data } = useQuery({
		queryKey: ['access', 'status'],
		queryFn: accessStatus,
		enabled: remote,
		staleTime: 60_000,
	});
	return (cmd) => (remote && data ? disabledReason(cmd, data) : null);
}
