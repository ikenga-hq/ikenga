// Scratchpads: the project's notes at the left, the one being written at the
// right. In a narrow pane the picked one takes the list's place.

import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, FileText, Plus } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { cn } from '@/components/ui/utils';
import { ChangedError, type ScratchpadListEntry } from '@/lib/iyke/memory';
import { useShellStore } from '@/lib/shell/shell-store';
import { isRemoteWebSession } from '@/lib/tauri-cmd';
import { useNow } from '@/lib/use-now';
import {
	createPad,
	hasKeptPad,
	invalidateScratchpads,
	PAD_NAME,
	padKey,
	usePadStore,
	useScratchpadList,
} from '@/lib/work-lists/scratchpads';
import { projectScope } from '@/lib/work-lists/todos';
import { ago, errorText, writerName } from '@/lib/work-lists/words';
import { PanelButton } from '@/shell/notifications/needs-you-row';
import { CouldNotRead, Empty, Reading } from '@/shell/work-lists/list';
import { NotHere } from '@/shell/work-lists/not-here';
import { FIELD } from '@/shell/work-lists/page';
import { ScratchpadEditor } from './scratchpad-editor';

/** Spaces become dashes: "label call" is what people type. */
export const asPadName = (typed: string) => typed.trim().replace(/\s+/g, '-');

function padLine(pad: ScratchpadListEntry, scope: string, conflict: boolean): string {
	const by = writerName(pad.updated_by);
	if (conflict) return `${by && by !== 'you' ? by : 'Someone else'} changed it too`;
	if (hasKeptPad(scope, pad.name)) return 'Has words that aren’t saved';
	const first = pad.preview
		.split('\n')
		.map((l) => l.replace(/^#+\s*/, '').trim())
		.find(Boolean);
	return first ?? 'Empty';
}

function NewPad({
	scope,
	onMade,
	onCancel,
}: {
	scope: string;
	onMade: (name: string) => void;
	onCancel: () => void;
}) {
	const qc = useQueryClient();
	const [typed, setTyped] = useState('');
	const [problem, setProblem] = useState<string | null>(null);
	const [making, setMaking] = useState(false);
	const make = async (e: FormEvent) => {
		e.preventDefault();
		const name = asPadName(typed);
		if (!PAD_NAME.test(name)) {
			setProblem('Use letters, numbers, dots and dashes, and start with a letter or number.');
			return;
		}
		setMaking(true);
		try {
			await createPad(scope, name);
			await invalidateScratchpads(qc, scope);
			onMade(name);
		} catch (err) {
			setProblem(
				err instanceof ChangedError
					? `There is already a scratchpad called “${name}”.`
					: errorText(err)
			);
			setMaking(false);
		}
	};
	return (
		<form
			onSubmit={make}
			onKeyDown={(e) => {
				if (e.key === 'Escape') onCancel();
			}}
			className="flex flex-col gap-2 border-b border-border p-3"
		>
			<input
				// biome-ignore lint/a11y/noAutofocus: "New scratchpad" was just pressed
				autoFocus
				aria-label="Name of the new scratchpad"
				placeholder="Name, such as label-call"
				className={cn(FIELD, 'h-8')}
				value={typed}
				onChange={(e) => {
					setTyped(e.target.value);
					setProblem(null);
				}}
			/>
			{problem && (
				<p role="alert" className="text-xs text-[var(--danger-text)]">
					{problem}
				</p>
			)}
			<div className="flex gap-2">
				<PanelButton kind="primary" type="submit" disabled={!typed.trim() || making}>
					{making ? 'Making…' : 'Make it'}
				</PanelButton>
				<PanelButton kind="quiet" onClick={onCancel}>
					Cancel
				</PanelButton>
			</div>
		</form>
	);
}

function moveInList(e: KeyboardEvent<HTMLElement>) {
	const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
	if (!step) return;
	const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-pad]')];
	const next = rows[rows.indexOf(document.activeElement as HTMLElement) + step];
	if (!next) return;
	e.preventDefault();
	next.focus();
}

function Pads({ scope }: { scope: string }) {
	const now = useNow(30_000);
	const list = useScratchpadList(scope);
	const docs = usePadStore((s) => s.docs);
	const [picked, setPicked] = useState<string | null>(null);
	const [making, setMaking] = useState(false);
	const [find, setFind] = useState('');
	const rows = useRef<HTMLUListElement>(null);

	const wanted = find.trim().toLowerCase();
	const found = list.pads.filter(
		(p) =>
			!wanted || p.name.toLowerCase().includes(wanted) || p.preview.toLowerCase().includes(wanted)
	);
	// Renaming doesn't exist, so a name is the pad for as long as it lives.
	const back = () => {
		const name = picked;
		setPicked(null);
		setTimeout(() => {
			[...(rows.current?.querySelectorAll<HTMLElement>('[data-pad]') ?? [])]
				.find((el) => el.dataset.pad === name)
				?.focus();
		}, 0);
	};
	useEffect(() => {
		if (making) setFind('');
	}, [making]);

	return (
		<div
			data-testid="scratchpads-page"
			className="@container/pads flex h-full flex-col bg-background"
		>
			<header
				className={cn(
					'flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-border px-6 py-5',
					picked && 'hidden @min-[44rem]/pads:flex'
				)}
			>
				<div className="flex min-w-0 flex-col gap-1.5">
					<h1 className="text-[28px] font-medium leading-[1.15] text-foreground [font-family:var(--font-display)]">
						Scratchpads
					</h1>
					<p className="text-[13px] text-muted-foreground">
						Loose notes that you and your agents can both write in.
					</p>
				</div>
				<PanelButton kind="outline" onClick={() => setMaking(true)}>
					<Plus aria-hidden className="mr-1.5 h-4 w-4" />
					New scratchpad
				</PanelButton>
			</header>
			<div className="flex min-h-0 flex-1">
				<div
					className={cn(
						'flex w-full min-w-0 flex-col overflow-y-auto bg-[var(--bg-surface)] @min-[44rem]/pads:w-80 @min-[44rem]/pads:shrink-0 @min-[44rem]/pads:border-r @min-[44rem]/pads:border-border',
						picked && 'hidden @min-[44rem]/pads:flex'
					)}
				>
					{making && (
						<NewPad
							scope={scope}
							onCancel={() => setMaking(false)}
							onMade={(name) => {
								setMaking(false);
								setPicked(name);
							}}
						/>
					)}
					{list.problem && (
						<div className="p-3">
							<CouldNotRead
								what="Couldn’t read your scratchpads"
								why={list.problem}
								readAt={list.state === 'ready' ? list.readAt : undefined}
								now={now}
								onRetry={list.retry}
							/>
						</div>
					)}
					{list.state === 'loading' && (
						<div className="p-3">
							<Reading what="your scratchpads" />
						</div>
					)}
					{list.state === 'ready' && list.pads.length === 0 && !making && (
						<div className="p-3">
							<Empty
								title="No scratchpads yet"
								action={
									<PanelButton kind="outline" onClick={() => setMaking(true)}>
										New scratchpad
									</PanelButton>
								}
							>
								A place for plans, handoffs and loose thoughts. What an agent writes here shows up
								too.
							</Empty>
						</div>
					)}
					{list.pads.length > 0 && (
						<div className="shrink-0 p-3">
							<input
								type="search"
								aria-label="Find in scratchpads"
								placeholder="Find in scratchpads"
								className={cn(FIELD, 'h-8')}
								value={find}
								onChange={(e) => setFind(e.target.value)}
							/>
						</div>
					)}
					{list.pads.length > 0 && found.length === 0 && (
						<div className="p-3">
							<Empty
								title={`Nothing matches “${find.trim()}”`}
								action={
									<PanelButton kind="outline" onClick={() => setFind('')}>
										Clear search
									</PanelButton>
								}
							>
								Looked at the name and the first lines of {list.pads.length} in this project.
							</Empty>
						</div>
					)}
					<ul ref={rows} onKeyDown={moveInList} aria-label="Scratchpads">
						{found.map((p) => (
							<li key={p.name} className="border-b border-border-soft">
								<button
									type="button"
									data-pad={p.name}
									aria-current={p.name === picked ? 'true' : undefined}
									title={p.name}
									onClick={() => setPicked(p.name)}
									className={cn(
										'flex w-full min-w-0 items-center gap-3 px-4 py-2.5 text-left outline-none hover:bg-[var(--bg-raised)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
										p.name === picked && 'bg-[var(--bg-raised)]'
									)}
								>
									<FileText aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
									<span className="flex min-w-0 flex-1 flex-col gap-0.5">
										<span className="truncate text-[13px] font-medium text-foreground">
											{p.name}
										</span>
										<span className="truncate text-xs text-muted-foreground">
											{padLine(p, scope, Boolean(docs[padKey(scope, p.name)]?.conflict))}
										</span>
									</span>
									<span className="shrink-0 text-xs text-muted-foreground">
										{ago(p.updated_at, now)}
									</span>
								</button>
							</li>
						))}
					</ul>
				</div>
				<div className={cn('min-w-0 flex-1', !picked && 'hidden @min-[44rem]/pads:block')}>
					{picked ? (
						<ScratchpadEditor
							key={picked}
							scope={scope}
							name={picked}
							focus
							onGone={back}
							back={
								<span className="@min-[44rem]/pads:hidden">
									<PanelButton kind="quiet" onClick={back} aria-label="Back to the list">
										<ArrowLeft aria-hidden className="h-4 w-4" />
									</PanelButton>
								</span>
							}
						/>
					) : (
						list.pads.length > 0 && (
							<p className="p-6 text-[13px] text-muted-foreground">
								Pick a scratchpad to read or write in it.
							</p>
						)
					)}
				</div>
			</div>
		</div>
	);
}

export function ScratchpadsPage() {
	const projectId = useShellStore((s) => s.activeProjectId);
	if (isRemoteWebSession()) {
		return (
			<div data-testid="scratchpads-page" className="flex h-full flex-col gap-6 bg-background p-6">
				<h1 className="text-[28px] font-medium leading-[1.15] text-foreground [font-family:var(--font-display)]">
					Scratchpads
				</h1>
				<NotHere what="Scratchpads" />
			</div>
		);
	}
	const scope = projectScope(projectId);
	return <Pads key={scope} scope={scope} />;
}
