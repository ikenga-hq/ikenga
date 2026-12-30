// The folders the sidebar shows files of: the project's own, then its extra ones.
// In a browser, a default project without a folder has the server's home folder.

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { accessStatus } from '@/lib/access/client';
import { isAbsoluteServerPath } from '@/lib/fs-allowlist';
import { isDefaultProject } from '@/lib/ngwa/use-store-install';
import { useShellStore } from '@/lib/shell/shell-store';
import { fsRootsList } from '@/lib/tauri-cmd';
import { isRemoteWebSession } from '@/lib/transport';
import { homeDir } from '@/lib/transport/path-shim';

const stripTrailingSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);

export function useProjectRoots() {
	const activeProject = useShellStore((s) => s.activeProject);
	const isRemote = isRemoteWebSession();
	const isDefault = isDefaultProject(activeProject?.id);
	const hasNoRoot = !activeProject?.root_path;
	const shouldFallbackToHome = isRemote && isDefault && hasNoRoot;

	const { data: homePath, isLoading: homeLoading } = useQuery({
		queryKey: ['fs', 'home'],
		queryFn: homeDir,
		enabled: shouldFallbackToHome,
		staleTime: Number.POSITIVE_INFINITY,
	});

	const { data: allowlist, isLoading: allowlistLoading } = useQuery({
		queryKey: ['fs', 'roots-list'],
		queryFn: () => fsRootsList(),
		enabled: shouldFallbackToHome,
		staleTime: 30_000,
	});

	const { data: status } = useQuery({
		queryKey: ['access', 'status'],
		queryFn: accessStatus,
		enabled: shouldFallbackToHome,
		staleTime: 60_000,
	});

	const effectiveHome = useMemo(() => {
		if (!shouldFallbackToHome) return null;
		if (homePath && homePath !== '~' && isAbsoluteServerPath(homePath)) {
			return homePath;
		}
		if (allowlist && allowlist.length > 0 && isAbsoluteServerPath(allowlist[0])) {
			return allowlist[0];
		}
		return null;
	}, [shouldFallbackToHome, homePath, allowlist]);

	const isAllowed = useMemo(() => {
		if (!shouldFallbackToHome || !effectiveHome) return false;
		if (!allowlist || allowlist.length === 0) return false;
		const target = stripTrailingSlash(effectiveHome);
		return allowlist.some((root) => {
			const r = stripTrailingSlash(root);
			return target === r || target.startsWith(`${r}/`);
		});
	}, [shouldFallbackToHome, effectiveHome, allowlist]);

	const roots = useMemo(() => {
		const list: string[] = [];
		if (activeProject?.root_path) {
			list.push(activeProject.root_path);
		} else if (shouldFallbackToHome && effectiveHome && isAllowed) {
			list.push(effectiveHome);
		}
		for (const r of activeProject?.extra_roots ?? []) {
			if (!list.includes(r)) list.push(r);
		}
		return list;
	}, [
		activeProject?.root_path,
		activeProject?.extra_roots,
		shouldFallbackToHome,
		effectiveHome,
		isAllowed,
	]);

	return {
		roots,
		shouldFallbackToHome,
		loading: shouldFallbackToHome && (homeLoading || allowlistLoading),
		effectiveHome,
		isAllowed,
		status,
	};
}
