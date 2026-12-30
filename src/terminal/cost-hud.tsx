import { isRemoteWebSession, listen } from '@/lib/transport';
import { Activity, AlertTriangle, Cpu, DollarSign, Gauge, ShieldAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
	fetchStatuslineSnapshots,
	primeRemoteHooksInfo,
	useClaudeHooksUnavailableReason,
} from '@/lib/iyke/terminal-hooks';

export interface StatuslineSnapshot {
	ikenga_terminal_id?: string;
	session_id?: string;
	cwd?: string;
	transcript_path?: string;
	model?: { id?: string; display_name?: string };
	cost?: {
		total_cost_usd?: number;
		total_duration_ms?: number;
		total_api_duration_ms?: number;
		total_lines_added?: number;
		total_lines_removed?: number;
	};
	context_window?: {
		total_input_tokens?: number;
		total_output_tokens?: number;
		context_window_size?: number;
		used_percentage?: number;
		remaining_percentage?: number;
	};
	exceeds_200k_tokens?: boolean;
	effort?: { level?: string };
	thinking?: { enabled?: boolean };
	rate_limits?: {
		five_hour?: { used_percentage?: number; resets_at?: number };
		seven_day?: { used_percentage?: number; resets_at?: number };
	};
}

/** No session selected (the Companion's panel scope is empty): one action —
 *  ask the Companion to open its session picker. */
function NoSessionEmpty() {
	return (
		<div className="flex h-7 items-center justify-between border-b border-border/40 px-3 text-[11px] text-muted-foreground font-mono select-none">
			<span>No session selected</span>
			<button
				type="button"
				onClick={() => window.dispatchEvent(new CustomEvent('ikenga:companion-pick-session'))}
				className="rounded px-1.5 py-0.5 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				Choose a session
			</button>
		</div>
	);
}

/** Claude draws its statusline as soon as it has started. After this long without one it
 *  doesn't reach Ikenga, or it hasn't started yet. Its hooks say nothing of that themselves. */
const SILENT_MS = 60_000;

export function CostHud({ sessionId }: { sessionId?: string | null }) {
	const [snapshot, setSnapshot] = useState<StatuslineSnapshot | null>(null);
	const [silent, setSilent] = useState(false);
	const heard = snapshot !== null;

	useEffect(() => {
		if (heard) return;
		const late = setTimeout(() => setSilent(true), SILENT_MS);
		return () => clearTimeout(late);
	}, [heard]);
	const unavailable = useClaudeHooksUnavailableReason();

	useEffect(() => {
		// A reloaded browser tab may never have launched a terminal, so nothing
		// else has asked yet whether this server can take claude's statusline.
		if (isRemoteWebSession()) void primeRemoteHooksInfo();
	}, []);

	useEffect(() => {
		if (!sessionId) return;
		// Initial fetch of the snapshot map (the iyke bridge on the desktop, the
		// daemon's arm in a browser): we pick this terminal's snapshot and
		// ignore events from siblings.
		fetchStatuslineSnapshots<StatuslineSnapshot>()
			.then((data) => {
				if (data) {
					setSnapshot(data[sessionId] ?? null);
				}
			})
			.catch(() => {});

		// Subscribe to real-time statusline updates (Tauri's event bus on the
		// desktop, the daemon's `/ws/events` in a browser)
		let unlisten: (() => void) | undefined;
		listen<StatuslineSnapshot>('statusline://snapshot', (event) => {
			if (event.payload?.ikenga_terminal_id === sessionId) {
				setSnapshot(event.payload);
			}
		})
			.then((fn) => {
				unlisten = fn;
			})
			.catch(() => {});

		return () => {
			if (unlisten) unlisten();
		};
	}, []);

	if (!sessionId) return <NoSessionEmpty />;

	if (!snapshot) {
		return (
			<div className="flex h-7 items-center justify-between border-b border-border/40 bg-card px-3 text-[11px] text-muted-foreground backdrop-blur font-mono select-none">
				<div className="flex items-center gap-1.5">
					<Gauge className="h-3 w-3 text-muted-foreground/60" />
					{/* A server that can't wire claude's statusline would leave
					    "listening" waiting forever: say why instead. */}
					<span>
						{isRemoteWebSession() && unavailable
							? `Statusline telemetry: ${unavailable}`
							: silent
								? 'Nothing heard from Claude here yet. Its cost and steps can’t be shown.'
								: 'HUD: listening for statusline telemetry...'}
					</span>
				</div>
			</div>
		);
	}

	const usedPct = Math.round(snapshot.context_window?.used_percentage ?? 0);
	const cost = (snapshot.cost?.total_cost_usd ?? 0).toFixed(3);
	const modelName = snapshot.model?.display_name || snapshot.model?.id || 'Claude';
	const effortLevel = snapshot.effort?.level;
	const isThinking = snapshot.thinking?.enabled;
	const exceeds200k = snapshot.exceeds_200k_tokens;
	const fiveHourRate = snapshot.rate_limits?.five_hour?.used_percentage;

	return (
		<div className="flex h-7 items-center justify-between border-b border-border/40 bg-card px-3 text-[11px] text-foreground font-mono select-none">
			{/* Left Section: Model, Effort & Thinking */}
			<div className="flex items-center gap-2 overflow-hidden">
				<div className="flex items-center gap-1 text-foreground font-medium shrink-0">
					<Cpu className="h-3 w-3 text-sky-400" />
					<span className="truncate max-w-[130px]">{modelName}</span>
				</div>

				{effortLevel && (
					<span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
						effort: {effortLevel}
					</span>
				)}

				{isThinking && (
					<span className="flex items-center gap-1 rounded bg-purple-950/60 border border-purple-800/40 px-1.5 py-0.5 text-[10px] text-purple-300">
						<Activity className="h-2.5 w-2.5 text-purple-400 animate-pulse" />
						thinking
					</span>
				)}
			</div>

			{/* Center Section: Context Window Gauge */}
			<div className="flex items-center gap-2 shrink-0">
				<div className="flex items-center gap-1.5">
					<Gauge className="h-3 w-3 text-emerald-400" />
					<span>CTX: {usedPct}%</span>
					<div className="h-1.5 w-16 rounded-full bg-muted overflow-hidden">
						<div
							className={`h-full transition-all duration-300 ${
								usedPct > 80 ? 'bg-amber-500' : usedPct > 90 ? 'bg-rose-500' : 'bg-emerald-500'
							}`}
							style={{ width: `${Math.min(100, Math.max(0, usedPct))}%` }}
						/>
					</div>
				</div>

				{exceeds200k && (
					<span className="flex items-center gap-1 rounded bg-amber-950/80 border border-amber-800/60 px-1.5 py-0.5 text-[10px] text-amber-300">
						<AlertTriangle className="h-3 w-3 text-amber-400" />
						&gt;200k tokens
					</span>
				)}
			</div>

			{/* Right Section: Cost & Rate Limits */}
			<div className="flex items-center gap-2 shrink-0">
				{fiveHourRate !== undefined && (
					<div
						className="flex items-center gap-1 text-muted-foreground text-[10px]"
						title="5-hour rate limit used"
					>
						<ShieldAlert className="h-2.5 w-2.5 text-muted-foreground" />
						<span>5h: {Math.round(fiveHourRate)}%</span>
					</div>
				)}

				<div className="flex items-center gap-0.5 font-semibold text-emerald-400">
					<DollarSign className="h-3 w-3" />
					<span>{cost}</span>
				</div>
			</div>
		</div>
	);
}
