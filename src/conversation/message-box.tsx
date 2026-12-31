// The box a message is written in: text, files, `@` for a project file, and
// the row of controls. The composer and the start form both use it.
import {
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from 'react';

import { personOnly } from '@/lib/person-only';
import { fsSearch } from '@/lib/tauri-cmd';
import type { SlashCommand } from '@/lib/transport/chat-client';
import { AttachButton, AttachmentList, DropArea } from './attachments';
import {
	addFiles,
	addPaths,
	mention,
	readyFiles,
	refuseFile,
	removeFile,
	setDraftText,
	useDraft,
} from './drafts';
import type { SessionFile } from './files';
import { Btn } from './parts';

const SHOWN = 8;

/** A path inside `root`, as it is written after `@`. */
function relative(path: string, root: string): string {
	const base = root.replace(/[\\/]+$/, '');
	return path.startsWith(base) && /^[\\/]/.test(path.slice(base.length))
		? path.slice(base.length + 1)
		: path;
}

/** Best first: the name starts with it, then the shorter path. */
export function rankFiles(paths: string[], root: string, typed: string): string[] {
	const want = typed.toLowerCase();
	const name = want.split('/').pop() ?? '';
	const score = (p: string) => (p.toLowerCase().split(/[\\/]/).pop()?.startsWith(name) ? 0 : 1);
	return paths
		.map((p) => relative(p, root))
		.filter((p) => p.replace(/\\/g, '/').toLowerCase().includes(want))
		.sort((a, b) => score(a) - score(b) || a.length - b.length || a.localeCompare(b))
		.slice(0, SHOWN);
}

/** Best first: the name starts with it, then another name for it does, then
 *  the name has it somewhere. Else in the engine's own order. */
export function rankCommands(commands: SlashCommand[], typed: string): SlashCommand[] {
	const want = typed.toLowerCase();
	const score = (c: SlashCommand) => {
		const name = c.name.toLowerCase();
		if (name.startsWith(want)) return 0;
		if (c.aliases?.some((a) => a.toLowerCase().startsWith(want))) return 1;
		return name.includes(want) ? 2 : 3;
	};
	return commands
		.map((c) => ({ c, score: score(c) }))
		.filter((x) => x.score < 3)
		.sort((a, b) => a.score - b.score)
		.map((x) => x.c);
}

/** The project files that match the `@word` before the cursor. */
function useFileMatches(root: string | null, typed: string | null): string[] {
	const [found, setFound] = useState<{ typed: string; paths: string[] } | null>(null);
	useEffect(() => {
		const name = typed?.split('/').pop();
		if (!root || !typed || !name) {
			setFound(null);
			return;
		}
		let live = true;
		const timer = setTimeout(() => {
			fsSearch(root, name, false, false, 200).then(
				({ matches }) => live && setFound({ typed, paths: rankFiles(matches, root, typed) }),
				// No access to files, or no such folder: `@` is just a character.
				() => live && setFound(null)
			);
		}, 120);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [root, typed]);
	return typed && found ? found.paths : [];
}

/** How far the phone's keyboard covers an element, kept as its bottom padding.
 *  Browsers don't shrink the page for it. */
export function useAboveKeyboard(ref: RefObject<HTMLElement | null>, on: boolean): void {
	useEffect(() => {
		const view = window.visualViewport;
		if (!on || !view) return;
		const fit = () => {
			const el = ref.current;
			if (!el) return;
			const hidden =
				view.scale > 1.01
					? 0 // Zoomed in, which also makes it smaller.
					: el.getBoundingClientRect().bottom - (view.offsetTop + view.height);
			el.style.setProperty('--cvw-keyboard', `${Math.max(0, Math.round(hidden))}px`);
		};
		fit();
		view.addEventListener('resize', fit);
		view.addEventListener('scroll', fit);
		return () => {
			view.removeEventListener('resize', fit);
			view.removeEventListener('scroll', fit);
		};
	}, [ref, on]);
}

export interface MessageBoxProps {
	/** Which draft (`drafts.ts`). */
	draftId: string;
	/** Where files are uploaded; `null` while there is no conversation. */
	sessionId: string | null;
	/** Where `@` looks for files. */
	root: string | null;
	/** What `/` offers at the start of a message. */
	commands?: SlashCommand[];
	/** The element at the bottom of the screen that holds this. Files may be
	 *  dropped anywhere on its parent. */
	foot: RefObject<HTMLElement | null>;
	input: RefObject<HTMLTextAreaElement | null>;
	touch: boolean;
	label: string;
	placeholder: string;
	/** Above the text, about the next message. */
	lead?: ReactNode;
	/** Beside the paperclip: the engine, the model and the mode. */
	tools?: ReactNode;
	/** Before the send button. */
	stop?: ReactNode;
	send: string;
	/** Only a person may send: what is sent starts something that asks nothing. */
	personOnly?: boolean;
	/** The send button is the main one on screen. */
	main: boolean;
	/** Why it can't be sent now, or `null`. Writing always works. */
	blocked: string | null;
	/** `blocked` is worth showing, not only saying. */
	blockedIcon?: ReactNode;
	busy?: boolean;
	keys?: ReactNode;
	/** Something was written, so a message is likely to come. */
	onWriting?: () => void;
	onSend: (text: string, files: SessionFile[]) => void;
}

export function MessageBox(props: MessageBoxProps) {
	const { draftId, sessionId, root, foot, input, touch, blocked, busy } = props;
	const id = useId();
	const draft = useDraft(draftId);
	/** With the `@` or `/` before it. */
	const [typed, setTyped] = useState<string | null>(null);
	const list = useRef<HTMLDivElement>(null);
	const [closed, setClosed] = useState<string | null>(null);
	const [at, setAt] = useState(0);
	const [said, setSaid] = useState('');
	const caret = useRef<number | null>(null);

	const files = readyFiles(draft);
	const uploading = draft.files.some((f) => f.status === 'uploading');
	const held = draft.files.some((f) => f.status === 'held');
	const empty = !draft.text.trim() && files.length === 0 && !held;
	const why =
		blocked ??
		(uploading ? 'You can send when the upload finishes.' : null) ??
		(empty ? 'Write a message or attach a file first.' : null);

	// Uploading needs the server too.
	const noFiles = Boolean(busy) || (sessionId !== null && blocked !== null);

	const looking = typed === closed ? null : typed;
	const paths = useFileMatches(root, looking?.startsWith('@') ? looking.slice(1) : null);
	const commands = looking?.startsWith('/')
		? rankCommands(props.commands ?? [], looking.slice(1))
		: [];
	const matches = [
		...commands.map((c) => ({ key: c.name, added: `/${c.name} `, command: c })),
		...paths.map((path) => ({ key: path, added: `${mention(path)} `, command: null })),
	];
	const chosen = Math.min(at, matches.length - 1);
	const open = matches.length > 0;

	// biome-ignore lint/correctness/useExhaustiveDependencies: when another one is chosen
	useEffect(() => {
		const el = list.current?.querySelector('[aria-selected="true"]');
		el?.scrollIntoView?.({ block: 'nearest' });
	}, [chosen, typed]);

	// Fits its text. Chromium does this by itself; Safari and WebKitGTK don't.
	// biome-ignore lint/correctness/useExhaustiveDependencies: measured again when the text changes
	useLayoutEffect(() => {
		const el = input.current;
		if (!el) return;
		if (caret.current !== null) {
			el.setSelectionRange(caret.current, caret.current);
			caret.current = null;
		}
		if (window.CSS?.supports?.('field-sizing', 'content')) return;
		el.style.height = 'auto';
		el.style.height = `${el.scrollHeight}px`;
	}, [draft.text, input]);

	const look = (el: HTMLTextAreaElement) => {
		const before = el.value.slice(0, el.selectionStart);
		const word =
			el.selectionStart === el.selectionEnd
				? (/^\/[^\s/]*$/.exec(before)?.[0] ?? /(?:^|\s)(@[^\s@"]+)$/.exec(before)?.[1] ?? null)
				: null;
		if (word !== typed) setAt(0);
		setTyped(word);
		if (word === null) setClosed(null);
	};

	const pick = (added: string) => {
		const el = input.current;
		if (!el || typed === null) return;
		const end = el.selectionStart;
		const start = end - typed.length;
		caret.current = start + added.length;
		setDraftText(draftId, `${draft.text.slice(0, start)}${added}${draft.text.slice(end)}`);
		setTyped(null);
		el.focus();
	};

	const submit = () => {
		if (busy) return;
		if (why) {
			// Said again even when it is the same sentence.
			setSaid('');
			requestAnimationFrame(() => setSaid(why));
			return;
		}
		setSaid('');
		setTyped(null);
		props.onSend(draft.text.trim(), files);
		// On a phone that would bring the keyboard back.
		if (!touch) input.current?.focus({ preventScroll: true });
	};

	const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		// The key that ends a composition belongs to the input method.
		if (e.nativeEvent.isComposing || e.keyCode === 229) return;
		const plain = !e.altKey && !e.ctrlKey && !e.metaKey;
		if (open && plain) {
			const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
			if (step) {
				e.preventDefault();
				setAt((chosen + step + matches.length) % matches.length);
				return;
			}
			// A command that is written out is sent, not completed.
			const whole = matches[chosen].added.trim() === draft.text.trim();
			const enter = e.key === 'Enter' && !(whole && matches[chosen].command && !touch);
			if ((enter || e.key === 'Tab') && !e.shiftKey) {
				e.preventDefault();
				pick(matches[chosen].added);
				return;
			}
			if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				setClosed(typed);
				return;
			}
		}
		if (e.key === 'Enter' && !e.shiftKey && plain && !touch) {
			e.preventDefault();
			if (props.personOnly && !e.nativeEvent.isTrusted) return;
			submit();
		} else if (e.key === 'Escape') {
			const log = foot.current?.parentElement?.querySelector<HTMLElement>('[role="log"]');
			if (log) {
				e.preventDefault();
				log.focus();
			}
		}
	};

	const take = (list: File[]) => addFiles(draftId, sessionId, list);
	const showWhy = blocked ? props.blockedIcon !== undefined : uploading;

	return (
		<>
			<form
				className="cvw-box-in"
				onSubmit={(e) => {
					e.preventDefault();
					submit();
				}}
			>
				{open && (
					<div
						ref={list}
						className="cvw-files"
						id={`${id}l`}
						role="listbox"
						aria-label={commands.length > 0 ? 'Commands' : 'Project files'}
					>
						{matches.map(({ key, added, command }, i) => (
							// biome-ignore lint/a11y/useKeyWithClickEvents: the keys are the text box's
							<div
								key={key}
								id={`${id}o${i}`}
								role="option"
								tabIndex={-1}
								aria-selected={i === chosen}
								onMouseDown={(e) => e.preventDefault()}
								onClick={() => pick(added)}
							>
								{command ? (
									<>
										<span className="name">
											/{command.name}
											{command.hint && <i> {command.hint}</i>}
										</span>
										<small>{command.description}</small>
									</>
								) : (
									key
								)}
							</div>
						))}
					</div>
				)}
				{props.lead && <p className="cvw-lead">{props.lead}</p>}
				<textarea
					ref={input}
					rows={1}
					role="combobox"
					aria-label={props.label}
					aria-autocomplete="list"
					aria-expanded={open}
					aria-controls={open ? `${id}l` : undefined}
					aria-activedescendant={open ? `${id}o${chosen}` : undefined}
					aria-describedby={showWhy ? `${id}w` : undefined}
					placeholder={props.placeholder}
					value={draft.text}
					readOnly={busy}
					onChange={(e) => {
						setDraftText(draftId, e.target.value);
						if (e.target.value.trim()) props.onWriting?.();
						look(e.target);
					}}
					onSelect={(e) => look(e.currentTarget)}
					onBlur={() => setTyped(null)}
					onKeyDown={onKeyDown}
					onPaste={(e) => {
						// Office copies a picture of the text along with it: the text wins.
						if (noFiles || e.clipboardData.files.length === 0) return;
						if (e.clipboardData.getData('text/plain')) return;
						e.preventDefault();
						take([...e.clipboardData.files]);
					}}
				/>
				{draft.files.length > 0 && (
					<AttachmentList
						files={draft.files}
						onRemove={(key, index) => {
							removeFile(draftId, sessionId, key);
							requestAnimationFrame(() => {
								const left = foot.current?.querySelectorAll<HTMLElement>('.cvw-atts .cvw-btn');
								const next = left?.[Math.min(index, left.length - 1)];
								(next ?? (touch ? null : input.current))?.focus();
							});
						}}
					/>
				)}
				<div className="cvw-tools">
					<AttachButton touch={touch} disabled={noFiles} onFiles={take} />
					{props.tools}
					<span className="go">
						{props.stop}
						<Btn
							type="submit"
							look={props.main ? 'main' : undefined}
							off={why !== null || busy}
							data-send=""
							{...(props.personOnly ? personOnly : {})}
							aria-describedby={showWhy ? `${id}w` : undefined}
						>
							{props.send}
						</Btn>
					</span>
				</div>
			</form>
			{showWhy ? (
				<p className="cvw-hint" id={`${id}w`}>
					{blocked && props.blockedIcon}
					<span>{why}</span>
				</p>
			) : (
				!touch && props.keys && <p className="cvw-hint keys">{props.keys}</p>
			)}
			<span className="sr-only" role="status">
				{said || draft.news}
			</span>
			<DropArea
				inside={foot}
				enabled={!noFiles}
				onFiles={take}
				onFolder={(name) => refuseFile(draftId, name, 'A folder can’t be attached')}
				onPaths={(paths) => void addPaths(draftId, sessionId, paths)}
			/>
		</>
	);
}
