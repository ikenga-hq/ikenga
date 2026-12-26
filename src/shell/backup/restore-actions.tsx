// The two parts of someone's own shortcuts and actions in the restore window. What runs
// something stands there whole and is never ticked by itself.

import type { ReactNode } from 'react';

import type { ActionsPreview, RestoredAction } from '@/lib/tauri-cmd';
import { menuLabel } from '@/shell/actions/shared/menu-label';
import { asks, keyChangeWords, keyWords, runWords, seen, sends } from './actions-words';

/** Whether there is anything to say about each of the two. */
export function partsOf(actions: ActionsPreview | null) {
	return {
		shortcuts: !!actions && actions.keys.length + actions.opens.length + actions.menus.length > 0,
		commands: !!actions && actions.commands.length + actions.loose.length > 0,
	};
}

/** A text from the backup, all of it. */
function Whole({ children }: { children: string }) {
	return (
		<bdi className="whitespace-pre-wrap [overflow-wrap:anywhere]">
			<Signs>{children}</Signs>
		</bdi>
	);
}

/** Something that is run or opened: each sign by itself and where it is written, also
 *  between words that go from right to left. */
function Mono({ children }: { children: string }) {
	return (
		<bdo
			dir="ltr"
			className="whitespace-pre-wrap font-mono text-foreground [font-variant-ligatures:none] [overflow-wrap:anywhere]"
		>
			<Signs>{children}</Signs>
		</bdo>
	);
}

function Signs({ children }: { children: string }) {
	return seen(children).map((s, i) =>
		'text' in s ? (
			s.text
		) : (
			// biome-ignore lint/suspicious/noArrayIndexKey: the text never changes
			<span key={i}>
				<span className="mx-0.5 rounded-sm border border-[var(--danger-text)] px-1 font-sans text-xs text-[var(--danger-text)]">
					{s.sign}
				</span>
				{s.sign === 'new line' && '\n'}
			</span>
		)
	);
}

export function ShortcutChanges({ actions }: { actions: ActionsPreview }) {
	return (
		<>
			{actions.keys.length > 0 && (
				<ul className="list-disc pl-4 [overflow-wrap:anywhere]" aria-label="Keys">
					{actions.keys.map((k) => (
						<li key={`${k.key} ${k.when} ${k.platform} ${k.everywhere} ${k.command} ${k.removes}`}>
							<Whole>{keyChangeWords(k)}</Whole>
						</li>
					))}
				</ul>
			)}
			{actions.opens.length > 0 && (
				<div>
					<h4 className="text-foreground">Actions that only open something</h4>
					<ul className="list-disc pl-4">
						{actions.opens.map((a) => (
							<li key={a.id}>
								<Whole>{a.name}</Whole>: <Mono>{runWords(a.run).what}</Mono>
								{a.before && (
									<>
										{' '}
										(now: <Mono>{runWords(a.before.run).what}</Mono>)
									</>
								)}
							</li>
						))}
					</ul>
				</div>
			)}
			{actions.menus.length > 0 && (
				<p>
					Menus in another order: <Whole>{actions.menus.map(menuLabel).join(', ')}</Whole>.
				</p>
			)}
		</>
	);
}

export function Commands({
	actions,
	on,
	shortcuts,
}: {
	actions: ActionsPreview;
	on: boolean;
	shortcuts: boolean;
}) {
	return (
		<>
			<p>
				Your own actions run without asking anyone. Bring these back only if you know what each of
				them does.
				{on && !shortcuts && ' Their keys stay out, as the shortcuts do.'}
			</p>
			<ul className="space-y-2" aria-label="Actions that run something">
				{actions.commands.map((a) => (
					<Command key={a.id} a={a} />
				))}
			</ul>
			{actions.loose.length > 0 && (
				<div>
					<h4 className="text-foreground">Keys and menus for actions that aren’t in the backup</h4>
					<ul className="list-disc pl-4 [overflow-wrap:anywhere]">
						{actions.loose.map((l) => (
							<li key={l.id}>
								<Whole>
									{`${l.id}: ${[...l.keys.map(keyWords), ...l.menus.map(menuLabel)].join('; ')}`}
								</Whole>
								{l.taken && '. Something else has that name here, so they stay out'}
							</li>
						))}
					</ul>
				</div>
			)}
		</>
	);
}

function Command({ a }: { a: RestoredAction }) {
	const { does, what } = runWords(a.run);
	const folder = typeof a.run.cwd === 'string' ? a.run.cwd : '';
	const asksNow = asks(a.run);
	const stopsAsking = asksNow === false && a.before && asks(a.before.run) === true;
	const later = Object.entries(a.unknown);
	return (
		<li className="space-y-1 rounded-md border border-border p-2.5" data-action={a.id}>
			<div className="flex flex-wrap items-baseline justify-between gap-x-3">
				<span className="font-medium text-foreground">
					<Whole>{a.name}</Whole>
				</span>
				<span>{a.only_key ? 'Here already, with a new key' : a.before ? 'Changed' : 'New'}</span>
			</div>
			<p>{does}</p>
			<pre className="m-0 rounded bg-[var(--bg-sunken)] px-2 py-1.5 font-mono text-xs text-foreground">
				<Mono>{what}</Mono>
			</pre>
			{folder && (
				<p>
					In <Mono>{folder}</Mono>
				</p>
			)}
			{a.before && !a.only_key && (
				<p>
					Here it is <Mono>{runWords(a.before.run).what}</Mono>
					{a.before.name !== a.name && (
						<>
							, called <Whole>{a.before.name}</Whole>
						</>
					)}
				</p>
			)}
			{a.keys.length > 0 && (
				<p>
					Key: <Whole>{a.keys.map(keyWords).join('; ')}</Whole>
				</p>
			)}
			{a.menus.length > 0 && (
				<p>
					Menu: <Whole>{a.menus.map(menuLabel).join(', ')}</Whole>
				</p>
			)}
			{asksNow === true && <p>Asks first.</p>}
			{stopsAsking && <Careful>Asks first here, and not in the backup.</Careful>}
			{sends(a) && <Careful>Sends what is selected or open along to that address.</Careful>}
			{a.elsewhere && <Careful>Names a folder of another computer.</Careful>}
			{later.length > 0 && (
				<Careful>
					Has parts that this Ikenga doesn’t know:{' '}
					{later.map(([name, value]) => (
						<Mono key={name}>{`${name} ${JSON.stringify(value)} `}</Mono>
					))}
				</Careful>
			)}
		</li>
	);
}

function Careful({ children }: { children: ReactNode }) {
	return <p className="text-[var(--danger-text)]">{children}</p>;
}

/** What of them comes back in no case, and why. */
export function StaysOut({ actions }: { actions: ActionsPreview }) {
	return (
		<>
			{actions.problems.map((p) => (
				<p key={`${p.here} ${p.file}`} className="text-muted-foreground [overflow-wrap:anywhere]">
					{p.here
						? `Your ${what(p.file)} here can’t be read, so they stay as they are and nothing comes in from the backup.`
						: `Its ${what(p.file)} can’t be read, so yours stay as they are.`}{' '}
					({p.why})
				</p>
			))}
			{actions.too_long.length > 0 && (
				<p className="text-muted-foreground">
					Too long to be read here, so they stay out:{' '}
					{actions.too_long.map((name, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: two can have one name
						<span key={i}>
							{i > 0 && ', '}
							<Whole>{name}</Whole>
						</span>
					))}
					. They are in the backup, in actions.json.
				</p>
			)}
		</>
	);
}

const what = (file: string) => (file === 'actions.json' ? 'actions' : 'shortcuts');
