// The model, the effort and the mode, as far as the engine lets them change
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
import { EFFORT_NAMES } from '@/lib/settings/claude-start';
import type { AiAccount } from '@/lib/tauri-cmd';
import { byProvider, modelName, useEngineModels } from './engine-models';
import { companyOf, ENGINES, useEngines, whyNot } from './engines';
import { loosens, MODES, modeName, SKIP } from './modes';
import { Btn, engineName } from './parts';
import { type Choice, ConfirmSwitch, OtherEngine } from './switch-engine';
import { useSheet } from './use-sheet';

const ORDER = Object.keys(MODES);

const effortName = (effort: string) => EFFORT_NAMES[effort] ?? effort;

export function EngineMenu({
	engine,
	cwd,
	account,
	model,
	canSetModel,
	onModel,
	effort = null,
	efforts = [],
	usualEffort,
	onEffort,
	mode,
	modes,
	modeBlocked,
	onMode,
	others,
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
	/** `null`: the engine's usual one. */
	effort?: string | null;
	/** What this engine can be told. None: it isn't offered. */
	efforts?: readonly string[];
	/** What the usual one is, where that is known. */
	usualEffort?: string | null;
	onEffort?: (effort: string | null) => void;
	mode: string;
	modes: readonly string[];
	/** Why this person can't choose a mode, or `null`. */
	modeBlocked: (mode: string) => string | null;
	onMode: (mode: string) => void;
	/** In a conversation: going on with another engine. */
	others?: {
		onEngine: (engine: string, model: string | null) => void;
		/** Why not now, or `null`. */
		blocked: string | null;
		/** Nothing has been said, so nothing would be passed on. */
		fresh: boolean;
		/** Who had it on a shared key, and goes on with that. */
		shares?: readonly string[];
	};
	touch: boolean;
	disabled: boolean;
}) {
	const sheet = useSheet(touch);
	const [asking, setAsking] = useState(false);
	const [choice, setChoice] = useState<Choice | null>(null);
	const [unfolded, setUnfolded] = useState<string | null>(null);
	const engines = useEngines(sheet.open && !!others && !others.blocked);
	const claude = engine === 'claude-code';
	const known = useEngineModels(engine, cwd, account, sheet.open && canSetModel);
	const listed = canSetModel ? known.models : [];
	const using =
		(model && (findModel(model)?.id ?? model)) || (claude && defaultModelForRole('chi'));
	const models = using && listed.length && !listed.includes(using) ? [using, ...listed] : listed;
	const note = canSetModel ? known.note : null;
	const offered = [...modes].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
	const thinks = efforts.length > 0 && !!onEffort;
	if (!canSetModel && !thinks && offered.length === 0 && !others) return null;

	// Another engine's default is its own affair: it isn't named until chosen.
	const current = canSetModel ? (using ? modelName(using) : 'Default model') : null;
	const chosen = thinks && effort ? effortName(effort) : null;
	const inMode = offered.length > 0 ? modeName(mode) : null;
	const choose = (m: string) => {
		if (m === mode || modeBlocked(m)) return;
		if (m === SKIP) setAsking(true);
		else onMode(m);
	};
	const take = (c: Choice) => {
		setChoice(null);
		if (c.engine !== engine) others?.onEngine(c.engine, c.model);
		else if (c.model) onModel(c.model);
	};
	/** A company that hasn't had this conversation gets it only once that has
	 *  been said. */
	const pick = (c: Choice) => {
		const company = companyOf(c.engine, c.model);
		const same = company !== null && company === companyOf(engine, using || null);
		if (!others || others.fresh || same) take(c);
		else setChoice(c);
	};
	// Its models come while the menu is open, and can be hundreds: the modes go
	// above them, and nothing may move under the finger as they arrive.
	const loads = canSetModel && !claude;
	const modelPart = (
		<>
			<DropdownMenuLabel>Model</DropdownMenuLabel>
			{note && (
				<p className="note" role="status">
					{note}
				</p>
			)}
			{models.length > 0 && (
				<DropdownMenuRadioGroup
					value={using || ''}
					onValueChange={(m) => m !== using && pick({ engine, model: m })}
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
	const effortPart = (
		<>
			<DropdownMenuLabel>Effort</DropdownMenuLabel>
			<DropdownMenuRadioGroup
				value={effort ?? ''}
				onValueChange={(e) => e !== (effort ?? '') && onEffort?.(e || null)}
			>
				<DropdownMenuRadioItem value="">
					<span>
						Default
						<small>
							{usualEffort
								? `${effortName(usualEffort)}, as set in Settings`
								: claude
									? 'As set in Settings, or the model’s own'
									: `As ${engineName(engine)} is set up`}
						</small>
					</span>
				</DropdownMenuRadioItem>
				{efforts.map((e) => (
					<DropdownMenuRadioItem key={e} value={e}>
						{effortName(e)}
					</DropdownMenuRadioItem>
				))}
			</DropdownMenuRadioGroup>
		</>
	);
	const modePart = (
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
	const otherPart = others && (
		<>
			<DropdownMenuLabel>Continue with another engine</DropdownMenuLabel>
			{Object.keys(ENGINES)
				.filter((id) => id !== engine)
				.map((id) => (
					<OtherEngine
						key={id}
						engine={id}
						cwd={cwd}
						account={others.shares?.includes(id) ? 'shared' : null}
						blocked={
							others.blocked ??
							(engines.found
								? whyNot(id, engines.found, others.shares)
								: engines.failed
									? 'Couldn’t check whether it is here. Open this menu again.'
									: null)
						}
						checking={!engines.found}
						open={unfolded === id}
						onOpen={(open) => setUnfolded(open ? id : null)}
						onChoose={pick}
					/>
				))}
		</>
	);
	const withModels = (models.length > 0 || note) && modelPart;
	const withEffort = thinks && effortPart;
	const withModes = offered.length > 0 && modePart;
	const parts = (
		loads
			? [withModes, withEffort, otherPart, withModels]
			: [withModels, withEffort, otherPart, withModes]
	).filter(Boolean);
	const name = engineName(engine);
	return (
		<>
			<ConfirmSwitch
				choice={choice}
				from={engine}
				mode={mode}
				touch={touch}
				onClose={() => setChoice(null)}
				onConfirm={take}
			/>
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
						aria-label={
							[
								current && (using ? `Model ${current}` : current),
								chosen && `effort ${chosen}`,
								inMode && `mode ${inMode}`,
							]
								.filter(Boolean)
								.join(', ') || 'Continue with another engine'
						}
					>
						{mode === SKIP ? (
							<ShieldOff aria-hidden="true" />
						) : (
							<SlidersHorizontal aria-hidden="true" />
						)}
						{current && <span>{current}</span>}
						{chosen && <span>{chosen}</span>}
						{inMode && <span className="mode">{MODES[mode]?.short ?? inMode}</span>}
					</Btn>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					className={cn('cvw-menu', touch && 'cvw-touch', loads && 'loads')}
					side="top"
					align="start"
				>
					{parts.map((part, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: they never change places
						<Fragment key={i}>
							{i > 0 && <DropdownMenuSeparator />}
							{part}
						</Fragment>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	);
}
