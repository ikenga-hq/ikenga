// What can be done about a problem, wherever it is shown: on the item in the
// list, on its page, and in System check.

import type { NgwaItem } from '@ikenga/contract';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useState } from 'react';
import { desktopOnlyReason } from '@/lib/desktop-only';
import { pkgHealthQueryKey, registryNameMatches } from '@/lib/ngwa/broken-pkgs';
import { issueWords, stoppedText } from '@/lib/ngwa/equipment';
import { kernelQueryKey, violationsQueryKey } from '@/lib/ngwa/use-equipment';
import { ngwaSnapshotQueryKey } from '@/lib/ngwa/use-ngwa-snapshot';
import { useRegistryIndex } from '@/lib/registry/use-registry';
import {
	isUnregisteredPkgIssue,
	type PkgHealthIssue,
	type PkgHealthRemoveAllResult,
	type PkgHealthRemoveResult,
	type PkgPermissionViolation,
	pkgHealthRemoveAll,
	pkgPermissionViolationsClear,
	pkgSupervisorRestart,
} from '@/lib/tauri-cmd';
import { handToChi } from '@/shell/companion/companion-store';
import {
	type Notice,
	removeAllRequest,
	removeRequest,
	summarizeRemove,
	summarizeRemoveAll,
} from './install-checks';
import { type ConfirmRequest, errText, NgwaConfirmDialog } from './ngwa-scope-model';
import { NgwaTrustSheet } from './ngwa-trust-sheet';

export function useProblemActions() {
	const qc = useQueryClient();
	const navigate = useNavigate();
	const registry = useRegistryIndex().data?.index.pkgs ?? [];
	const [confirm, setConfirm] = useState<(ConfirmRequest & { after: () => Notice }) | null>(null);
	const [notice, setNotice] = useState<Notice | null>(null);
	const [reviewing, setReviewing] = useState<NgwaItem | null>(null);

	const reread = useCallback(() => {
		for (const queryKey of [
			pkgHealthQueryKey,
			violationsQueryKey,
			ngwaSnapshotQueryKey,
			kernelQueryKey,
		]) {
			void qc.invalidateQueries({ queryKey });
		}
	}, [qc]);

	/** Ask, run, then say what the run reported. */
	function ask<T>(req: Omit<ConfirmRequest, 'run'>, run: () => Promise<T>, say: (r: T) => Notice) {
		let result: T;
		setConfirm({
			...req,
			run: async () => {
				result = await run();
			},
			after: () => say(result),
		});
	}

	const canReinstall = (i: PkgHealthIssue) =>
		isUnregisteredPkgIssue(i.issue) && registry.some((e) => registryNameMatches(e.name, i.id));

	return {
		notice,
		/** Why packages can't be removed or installed from here, or undefined. */
		desktopOnly: desktopOnlyReason() || undefined,
		canReinstall,
		/** The Store opens on it; installing still goes through its sheet. */
		reinstall: (id: string) => void navigate({ to: '/ngwa/store', search: { pkg: id } }),
		remove: (i: PkgHealthIssue) => {
			const req = removeRequest(i, canReinstall(i));
			ask(req, req.run as () => Promise<PkgHealthRemoveResult | null>, (r) =>
				summarizeRemove(i.id, r)
			);
		},
		removeAll: (issues: readonly PkgHealthIssue[]) => {
			const req = removeAllRequest(
				issues,
				issues.filter(canReinstall).map((i) => i.id),
				pkgHealthRemoveAll
			);
			ask(req, req.run as () => Promise<PkgHealthRemoveAllResult | null>, (r) => {
				if (!r) return { tone: 'err', text: 'It didn’t say what was removed. Check again.' };
				// Its own check afterwards is the newest there is.
				if (!r.rescan_error) qc.setQueryData(pkgHealthQueryKey, r.remaining);
				return summarizeRemoveAll(r);
			});
		},
		clearStopped: (id: string, name: string, n: number) =>
			ask(
				{
					title: `Clear what ${name} was stopped from doing?`,
					confirmLabel: 'Clear',
					body: (
						<p>
							{n === 1 ? 'One entry is' : `${n} entries are`} deleted from the list. What {name} may
							do doesn’t change, and it is stopped again if it tries again. You can’t undo this.
						</p>
					),
				},
				() => pkgPermissionViolationsClear(id),
				() => ({ tone: 'ok', text: `Cleared the list for ${name}` })
			),
		restart: async (id: string, name: string) => {
			try {
				const ok = await pkgSupervisorRestart(id);
				setNotice(
					ok
						? { tone: 'ok', text: `Starting ${name} again` }
						: { tone: 'err', text: `${name} has no background part running here` }
				);
			} catch (e) {
				setNotice({ tone: 'err', text: `Couldn’t start ${name}: ${errText(e)}` });
			}
			reread();
		},
		review: (item: NgwaItem) => setReviewing(item),
		handOver: (i: PkgHealthIssue) =>
			handToChi(
				`Look at the Ikenga package ${i.id}. ${issueWords(i).text}.${
					i.install_path ? ` It is at ${i.install_path}.` : ''
				} The check said: ${i.detail}`
			),
		handOverStopped: (id: string, vs: readonly PkgPermissionViolation[]) =>
			handToChi(
				`Look at why the Ikenga package ${id} was stopped. ${stoppedText(vs)}. It declared: ${
					vs[0]?.declared || 'nothing'
				}`
			),
		reread,
		dialogs: (
			<>
				<NgwaConfirmDialog
					request={confirm}
					onClose={(r) => {
						const asked = confirm;
						setConfirm(null);
						if (!r || !asked) return;
						setNotice(r.ok ? asked.after() : { tone: 'err', text: `Not done: ${r.error}` });
						reread();
					}}
				/>
				<NgwaTrustSheet
					open={reviewing !== null}
					onOpenChange={(o) => !o && setReviewing(null)}
					item={reviewing}
					mode="review"
				/>
			</>
		),
	};
}

export type ProblemActions = ReturnType<typeof useProblemActions>;
