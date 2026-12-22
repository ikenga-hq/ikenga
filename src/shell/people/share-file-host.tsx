import { useState } from 'react';

import { useShellStore } from '@/lib/shell/shell-store';

import { absoluteFilePath, linksOffered } from './file-link-model';
import { InviteDialog } from './invite-dialog';
import { useAccessStatus } from './members-model';
import { ShareByLinkDialog } from './share-by-link';
import { useShareFileStore } from './share-file';

/** What a file's "Share…" opens. Renders nothing until asked. */
export function ShareFileHost() {
	const path = useShareFileStore((s) => s.path);
	return path === null ? null : <ShareFile key={path} path={path} />;
}

/** A link when the server allows them; else an invitation to this file. */
function ShareFile({ path }: { path: string }) {
	const close = useShareFileStore((s) => s.close);
	const projectId = useShellStore((s) => s.activeProjectId) || 'default';
	const projectName = useShellStore(
		(s) => s.projects.find((p) => p.id === (s.activeProjectId || 'default'))?.display_name
	);
	const root = useShellStore((s) => s.activeProject?.root_path);
	const { status, loaded } = useAccessStatus();
	const [invite, setInvite] = useState(false);
	const absolute = absoluteFilePath(root, path);
	if (!loaded) return null;
	if (absolute && linksOffered(status) && !invite) {
		return <ShareByLinkDialog path={absolute} onClose={close} onInvite={() => setInvite(true)} />;
	}
	return (
		<InviteDialog
			projectId={projectId}
			projectName={projectName ?? projectId}
			file={path}
			onClose={close}
		/>
	);
}
