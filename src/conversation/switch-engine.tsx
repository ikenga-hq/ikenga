// Going on with a model of another company, mid-conversation
// (docs/chat/spec.md §5.6).
import { ChevronDown } from 'lucide-react';
import { Fragment } from 'react';

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from '@/components/ui/dialog';
import { DropdownMenuItem, DropdownMenuLabel } from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import type { AiAccount } from '@/lib/tauri-cmd';
import { byProvider, modelName, useEngineModels } from './engine-models';
import { companyOf, GOES_ALONG } from './engines';
import { modeName } from './modes';
import { Btn, EngineMark, engineName } from './parts';

/** What someone chose: `model: null` is the engine's own default. */
export interface Choice {
	engine: string;
	model: string | null;
}

const BRINGS: Record<string, string> = {
	'claude-code': 'Models from Anthropic',
	codex: 'Models from OpenAI',
	opencode: 'Models from the providers set up in it',
};

/** Another engine in the menu. Its models unfold under it, and it is asked
 *  for them only then: that runs its own command. */
export function OtherEngine({
	engine,
	cwd,
	account,
	blocked,
	checking,
	open,
	onOpen,
	onChoose,
}: {
	engine: string;
	cwd: string | null;
	/** What it would go on with, where that is known. */
	account: AiAccount | null;
	/** Why it can't be chosen, or `null`. */
	blocked: string | null;
	checking: boolean;
	open: boolean;
	onOpen: (open: boolean) => void;
	onChoose: (choice: Choice) => void;
}) {
	const shown = open && !blocked && !checking;
	const { models, note } = useEngineModels(engine, cwd, account, shown);
	return (
		<>
			{/* Not `disabled`: the keyboard would skip it, and its reason. */}
			<DropdownMenuItem
				className="other"
				aria-expanded={shown}
				aria-disabled={blocked || checking ? true : undefined}
				onSelect={(e) => {
					e.preventDefault();
					if (!blocked && !checking) onOpen(!open);
				}}
			>
				<EngineMark engine={engine} />
				<span>
					{engineName(engine)}
					<small>{blocked ?? (checking ? 'Checking…' : BRINGS[engine])}</small>
				</span>
				<ChevronDown aria-hidden="true" className={cn('fold', shown && 'open')} />
			</DropdownMenuItem>
			{shown && (
				<fieldset className="models" aria-label={`Models of ${engineName(engine)}`}>
					{engine !== 'claude-code' && (
						<DropdownMenuItem onSelect={() => onChoose({ engine, model: null })}>
							Default model
						</DropdownMenuItem>
					)}
					{note && (
						<p className="note" role="status">
							{note}
						</p>
					)}
					{byProvider(models).map(([provider, ids], _, all) => (
						<Fragment key={provider}>
							{all.length > 1 && provider && <DropdownMenuLabel>{provider}</DropdownMenuLabel>}
							{ids.map((model) => (
								<DropdownMenuItem key={model} onSelect={() => onChoose({ engine, model })}>
									{modelName(model)}
								</DropdownMenuItem>
							))}
						</Fragment>
					))}
				</fieldset>
			)}
		</>
	);
}

/** Said before anything goes to a company that hasn't had it. */
export function ConfirmSwitch({
	choice,
	from,
	mode,
	touch,
	onClose,
	onConfirm,
}: {
	choice: Choice | null;
	/** The engine that has it now. */
	from: string;
	mode: string;
	touch: boolean;
	onClose: () => void;
	onConfirm: (choice: Choice) => void;
}) {
	return (
		<Dialog open={choice !== null} onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				className={cn('cvw-sure sm:max-w-md', touch && 'cvw-touch')}
				showCloseButton={false}
			>
				{choice && <Confirm {...{ choice, from, mode, onClose, onConfirm }} />}
			</DialogContent>
		</Dialog>
	);
}

function Confirm({
	choice,
	from,
	mode,
	onClose,
	onConfirm,
}: {
	choice: Choice;
	from: string;
	mode: string;
	onClose: () => void;
	onConfirm: (choice: Choice) => void;
}) {
	const same = choice.engine === from;
	const name = engineName(choice.engine);
	const company = companyOf(choice.engine, choice.model);
	const model = choice.model && modelName(choice.model);
	const next = model ?? name;
	const to = company
		? `normally ${company}`
		: `the one whose model is set as the default in ${name}`;
	return (
		<>
			<DialogTitle>Continue with {next}?</DialogTitle>
			<DialogDescription className="text-foreground">
				{same
					? `From your next message on, ${name} sends this whole conversation, with what it read and ran, to the company behind this model: ${to}.`
					: `With your next message, ${name} gets the messages so far and a line for each step that was taken. They go to the company behind its model: ${to}.`}
			</DialogDescription>
			{!same && (
				<p className="text-muted-foreground text-sm">
					What commands printed isn’t passed on, but {name} works in the same folder and can read
					the files there. You can go back to {engineName(from)} at any time.
					{!GOES_ALONG.includes(mode) &&
						` ${name} asks first, as “${modeName(mode)}” doesn’t go along.`}
				</p>
			)}
			<DialogFooter>
				<Btn onClick={onClose}>{same ? 'Keep this model' : `Stay with ${engineName(from)}`}</Btn>
				<Btn look="main" onClick={() => onConfirm(choice)}>
					Continue with {next}
				</Btn>
			</DialogFooter>
		</>
	);
}
