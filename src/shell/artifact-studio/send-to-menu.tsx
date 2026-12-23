import { ChevronDown } from 'lucide-react';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PanelButton } from '@/components/ui/panel-button';
import { stateName } from '@/shell/companion/session-state';
import { type Place, placeName, type SessionPlace } from './send-to';

const idOf = (p: Place) => (p.kind === 'session' ? p.id : p.kind);

/** "To @lead ⌄" */
export function SendToMenu({
	to,
	sessions,
	onChoose,
}: {
	to: Place;
	sessions: readonly SessionPlace[];
	onChoose: (p: Place) => void;
}) {
	const others: Place[] = [{ kind: 'run' }, { kind: 'copy' }];
	const listed =
		to.kind === 'session' && !sessions.some((s) => s.id === to.id) ? [to, ...sessions] : sessions;
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<PanelButton kind="quiet" className="min-w-0" aria-label={`Send to: ${placeName(to)}`}>
					<span className="truncate">To {placeName(to)}</span>
					<ChevronDown aria-hidden className="ml-1 h-4 w-4 shrink-0" />
				</PanelButton>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="text-[13px]">
				<DropdownMenuRadioGroup
					value={idOf(to)}
					onValueChange={(v) => {
						const p = [...listed, ...others].find((x) => idOf(x) === v);
						if (p) onChoose(p);
					}}
				>
					{listed.map((s) => (
						<DropdownMenuRadioItem key={s.id} value={s.id} disabled={!s.ready}>
							{s.name}
							<span className="ml-3 text-xs text-muted-foreground">
								{s.ready ? stateName(s.state) : 'not running Claude'}
							</span>
						</DropdownMenuRadioItem>
					))}
					{listed.length > 0 && <DropdownMenuSeparator />}
					<DropdownMenuRadioItem value="run">Start a new run with it</DropdownMenuRadioItem>
					<DropdownMenuRadioItem value="copy">Copy it instead</DropdownMenuRadioItem>
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
