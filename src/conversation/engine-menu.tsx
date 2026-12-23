// The model and the mode, as far as the engine lets them change
// (docs/chat/spec.md §5): what it can't do is absent, what this person can't do
// stays, with the reason.
import { SlidersHorizontal } from 'lucide-react';
import { Fragment } from 'react';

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
import { byProvider, modelName, useEngineModels } from './engine-models';
import { Btn } from './parts';
import { useSheet } from './use-sheet';

const MODES: Record<string, { label: string; detail: string }> = {
	default: { label: 'Ask first', detail: 'Asks before it runs commands or edits files.' },
	auto: {
		label: 'Accept edits',
		detail: 'Edits files in this project without asking. Still asks for commands.',
	},
	plan: { label: 'Plan only', detail: 'Reads and plans. Changes nothing.' },
};
const ORDER = Object.keys(MODES);

export function EngineMenu({
	engine,
	cwd,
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
	const claude = engine === 'claude-code';
	const known = useEngineModels(engine, cwd, sheet.open && canSetModel);
	const listed = canSetModel ? known.models : [];
	const using =
		(model && (findModel(model)?.id ?? model)) || (claude && defaultModelForRole('chi'));
	const models = using && listed.length && !listed.includes(using) ? [using, ...listed] : listed;
	const note = canSetModel ? known.note : null;
	const offered = [...modes].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
	if (!canSetModel && offered.length === 0) return null;

	// Another engine's default is its own affair: it isn't named until chosen.
	const current = canSetModel ? (using ? modelName(using) : 'Default model') : null;
	const modeName = offered.length > 0 ? (MODES[mode]?.label ?? mode) : null;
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
			<DropdownMenuRadioGroup
				value={mode}
				onValueChange={(m) => m !== mode && !modeBlocked(m) && onMode(m)}
			>
				{offered.map((m) => {
					const blocked = m === mode ? null : modeBlocked(m);
					return (
						// Not `disabled`: the keyboard would skip it, and its reason.
						<DropdownMenuRadioItem
							key={m}
							value={m}
							aria-disabled={blocked ? true : undefined}
							onSelect={(e) => blocked && e.preventDefault()}
						>
							<span>
								{MODES[m]?.label ?? m}
								<small>{blocked ?? MODES[m]?.detail}</small>
							</span>
						</DropdownMenuRadioItem>
					);
				})}
			</DropdownMenuRadioGroup>
		</>
	);
	return (
		<DropdownMenu {...sheet.menu}>
			<DropdownMenuTrigger asChild disabled={disabled} {...sheet.trigger}>
				<Btn
					look="ghost"
					className="cvw-engine"
					aria-label={[
						current && (using ? `Model ${current}` : current),
						modeName && `mode ${modeName}`,
					]
						.filter(Boolean)
						.join(', ')}
				>
					<SlidersHorizontal aria-hidden="true" />
					{current && <span>{current}</span>}
					{modeName && <span className="mode">{modeName}</span>}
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
	);
}
