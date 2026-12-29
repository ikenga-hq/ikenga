// The model and the mode, as far as the engine lets them change
// (docs/chat/spec.md §5): what it can't do is absent, what this person can't do
// stays, with the reason.
import { ShieldOff, SlidersHorizontal } from 'lucide-react';
import { Fragment, useState } from 'react';

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from '@/components/ui/dialog';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/ui/utils';
import { defaultModelForRole, findModel } from '@/lib/model-catalog';
import { personOnly } from '@/lib/person-only';
import type { AiAccount } from '@/lib/tauri-cmd';
import { byProvider, modelName, useEngineModels } from './engine-models';
import { loosens, MODES, modeName, SKIP } from './modes';
import { Btn, engineName } from './parts';
import { useSheet } from './use-sheet';

const ORDER = Object.keys(MODES);

export function EngineMenu({
	engine,
	cwd,
	account,
	model,
	canSetModel,
	onModel,
	mode,
	modes,
	modeBlocked,
	onMode,
	touch,
	disabled,
}: {
	engine: string;
	/** Where it works: a project can bring models of its own. */
	cwd: string | null;
	/** What it runs on, or `null` where there is no choice. */
	account: AiAccount | null;
	/** `null`: the default for conversations. */
	model: string | null;
	canSetModel: boolean;
	onModel: (model: string) => void;
	mode: string;
	modes: readonly string[];
	/** Why this person can't choose a mode, or `null`. */
	modeBlocked: (mode: string) => string | null;
	onMode: (mode: string) => void;
	touch: boolean;
	disabled: boolean;
}) {
	const sheet = useSheet(touch);
	const [asking, setAsking] = useState(false);
	const claude = engine === 'claude-code';
	const known = useEngineModels(engine, cwd, account, sheet.open && canSetModel);
	const listed = canSetModel ? known.models : [];
	const using =
		(model && (findModel(model)?.id ?? model)) || (claude && defaultModelForRole('chi'));
	const models = using && listed.length && !listed.includes(using) ? [using, ...listed] : listed;
	const note = canSetModel ? known.note : null;
	const offered = [...modes].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
	if (!canSetModel && offered.length === 0) return null;

	// Another engine's default is its own affair: it isn't named until chosen.
	const current = canSetModel ? (using ? modelName(using) : 'Default model') : null;
	const inMode = offered.length > 0 ? modeName(mode) : null;
	const choose = (m: string) => {
		if (m === mode || modeBlocked(m)) return;
		if (m === SKIP) setAsking(true);
		else onMode(m);
	};
	// Its models come while the menu is open, and can be hundreds: the modes go
	// above them, and nothing may move under the finger as they arrive.
	const loads = canSetModel && !claude;
	const modelPart = (
		<>
			{(models.length > 0 || note) && <DropdownMenuLabel>Model</DropdownMenuLabel>}
			{note && (
				<p className="note" role="status">
					{note}
				</p>
			)}
			{models.length > 0 && (
				<DropdownMenuRadioGroup
					value={using || ''}
					onValueChange={(m) => m !== using && onModel(m)}
				>
					{byProvider(models).map(([provider, ids], _, all) => (
						<Fragment key={provider}>
							{all.length > 1 && provider && <DropdownMenuLabel>{provider}</DropdownMenuLabel>}
							{ids.map((m) => (
								<DropdownMenuRadioItem key={m} value={m}>
									{modelName(m)}
								</DropdownMenuRadioItem>
							))}
						</Fragment>
					))}
				</DropdownMenuRadioGroup>
			)}
		</>
	);
	const modePart = offered.length > 0 && (
		<>
			<DropdownMenuLabel>Mode</DropdownMenuLabel>
			<DropdownMenuRadioGroup value={mode} onValueChange={choose}>
				{offered.map((m) => {
					const blocked = m === mode ? null : modeBlocked(m);
					return (
						// Not `disabled`: the keyboard would skip it, and its reason.
						<DropdownMenuRadioItem
							key={m}
							value={m}
							aria-disabled={blocked ? true : undefined}
							onSelect={(e) => blocked && e.preventDefault()}
							{...(loosens(m) ? personOnly : {})}
						>
							<span>
								{modeName(m)}
								<small>{blocked ?? MODES[m]?.detail}</small>
							</span>
						</DropdownMenuRadioItem>
					);
				})}
			</DropdownMenuRadioGroup>
		</>
	);
	const name = engineName(engine);
	return (
		<>
			<Dialog open={asking} onOpenChange={setAsking}>
				<DialogContent
					className={cn('cvw-sure sm:max-w-md', touch && 'cvw-touch')}
					showCloseButton={false}
				>
					<DialogTitle>Skip all permissions?</DialogTitle>
					<DialogDescription className="text-foreground">
						{name} will run every command and edit every file without asking, in this conversation
						only. That includes deleting files, pushing code and sending data to the internet, also
						when something it reads tells it to.
					</DialogDescription>
					<p className="text-muted-foreground text-sm">
						What your own rules forbid stays forbidden. It asks first again when you change the mode
						back, from any device, or when Ikenga restarts.
					</p>
					<DialogFooter>
						<Btn onClick={() => setAsking(false)}>Keep asking</Btn>
						<Btn
							className="bad"
							{...personOnly}
							onClick={() => {
								setAsking(false);
								onMode(SKIP);
							}}
						>
							Skip all permissions
						</Btn>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			<DropdownMenu {...sheet.menu}>
				<DropdownMenuTrigger asChild disabled={disabled} {...sheet.trigger}>
					<Btn
						look="ghost"
						className={cn('cvw-engine', mode === SKIP && 'skips')}
						aria-label={[
							current && (using ? `Model ${current}` : current),
							inMode && `mode ${inMode}`,
						]
							.filter(Boolean)
							.join(', ')}
					>
						{mode === SKIP ? (
							<ShieldOff aria-hidden="true" />
						) : (
							<SlidersHorizontal aria-hidden="true" />
						)}
						{current && <span>{current}</span>}
						{inMode && <span className="mode">{MODES[mode]?.short ?? inMode}</span>}
					</Btn>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					className={cn('cvw-menu', touch && 'cvw-touch', loads && 'loads')}
					side="top"
					align="start"
				>
					{loads ? modePart : modelPart}
					{(models.length > 0 || note) && offered.length > 0 && <DropdownMenuSeparator />}
					{loads ? modelPart : modePart}
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	);
}
