import { useEditingStore } from '@/lib/editing/editing-store';

/** What is typed in `path` and not saved. The studio leaves it behind when this
 *  pane goes from the page to Compare. An editor open in another pane keeps it
 *  to itself, and is only known to have some. */
export function useUnsavedText(path: string): { text: string | null; elsewhere: boolean } {
	const text = useEditingStore((s) => {
		for (const e of Object.values(s.sessions)) {
			if (e.path === path && !e.mounted && !e.discarded && e.stash) return e.stash.draft;
		}
		return null;
	});
	const elsewhere = useEditingStore((s) =>
		Object.values(s.sessions).some((e) => e.path === path && e.mounted && !e.discarded && e.dirty)
	);
	return { text, elsewhere: elsewhere && text === null };
}
