// The model and the mode, as far as the engine lets them change
// (docs/chat/spec.md §5): what it can't do is absent, what this person can't do
// stays, with the reason.
import { SlidersHorizontal } from 'lucide-react';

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
import { defaultModelForRole, findModel, MODEL_CATALOG } from '@/lib/model-catalog';
import { Btn } from './parts';

const MODES: Record<string, { label: string; detail: string }> = {
	default: { label: 'Ask first', detail: 'Asks before it runs commands or edits files.' },
	auto: {
		label: 'Accept edits',
		detail: 'Edits files in this project without asking. Still asks for commands.',
	},
	plan: { label: 'Plan only', detail: 'Reads and plans. Changes nothing.' },
};
const ORDER = Object.keys(MODES);

const shortName = (id: string) => findModel(id)?.family.replace(/^Claude /, '') ?? id;

/** The catalog knows Claude's models. No engine lists its own yet. */
function modelsFor(engine: string): string[] {
	return engine === 'claude-code' ? MODEL_CATALOG.models.map((m) => m.id) : [];
}

export function EngineMenu({
	engine,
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
	const listed = canSetModel ? modelsFor(engine) : [];
	const using =
		(model && (findModel(model)?.id ?? model)) ||
		(engine === 'claude-code' ? defaultModelForRole('chi') : null);
	const models = using && listed.length && !listed.includes(using) ? [using, ...listed] : listed;
	const offered = [...modes].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
	if (models.length === 0 && offered.length === 0) return null;

	const modelName = using && models.length > 0 ? shortName(using) : null;
	const modeName = offered.length > 0 ? (MODES[mode]?.label ?? mode) : null;
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild disabled={disabled}>
				<Btn
					look="ghost"
					className="cvw-engine"
					aria-label={[modelName && `Model ${modelName}`, modeName && `mode ${modeName}`]
						.filter(Boolean)
						.join(', ')}
				>
					<SlidersHorizontal aria-hidden="true" />
					{modelName && <span>{modelName}</span>}
					{modeName && <span className="mode">{modeName}</span>}
				</Btn>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				className={cn('cvw-menu', touch && 'cvw-touch')}
				side="top"
				align="start"
			>
				{models.length > 0 && (
					<>
						<DropdownMenuLabel>Model</DropdownMenuLabel>
						<DropdownMenuRadioGroup
							value={using ?? ''}
							onValueChange={(m) => m !== using && onModel(m)}
						>
							{models.map((m) => (
								<DropdownMenuRadioItem key={m} value={m}>
									{shortName(m)}
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
					</>
				)}
				{models.length > 0 && offered.length > 0 && <DropdownMenuSeparator />}
				{offered.length > 0 && (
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
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
