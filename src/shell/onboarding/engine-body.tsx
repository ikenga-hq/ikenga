// Part 1 of first run: is there a coding agent here, and is it signed in?
// Says which of ready, signed out, none, couldn't check or still checking is
// true, and offers the one thing that helps. The rules are in `engines.ts`.

import { useEffect, useId, useRef, useState } from 'react';

import { WslUnavailableNotice } from '@/components/wsl-unavailable-notice';
import { firstAgentUnavailableText } from '@/lib/agent-unavailable';
import { copyText } from '@/lib/clipboard';
import type { AgentDetectMap } from '@/lib/shell/use-agent-detect';
import type { DetectedAgent } from '@/lib/tauri-cmd';
import { openExternalUrl } from '@/lib/transport';
import { honestRpcError } from '@/lib/transport/unavailable';
import { PanelButton } from '@/shell/notifications/needs-you-row';

import { EngineLogo } from './engine-logo';
import {
	customAgent,
	CUSTOM_ENGINE,
	ENGINE_IDS,
	ENGINES,
	type EngineState,
	engineName,
	engineWords,
	type KnownEngine,
} from './engines';
import { Choice, FOCUS, LIST, QUIET, Row } from './row';
import { SignIn } from './sign-in';
import { closeTerminal, openSignIn } from './start-session';

const nameOf = (agent: DetectedAgent) =>
	agent.id === CUSTOM_ENGINE ? agent.display : engineName(agent.id);

function words(state: EngineState, remote: boolean): { title: string; detail: string } {
	const here = remote ? 'on the server' : 'on this computer';
	switch (state.kind) {
		case 'checking':
			return { title: 'Looking for a coding agent', detail: 'This can take a few seconds.' };
		case 'ready': {
			const { agent } = state;
			if (agent.id === CUSTOM_ENGINE)
				return { title: `Using ${agent.display}`, detail: agent.executable_path };
			return {
				title: `${nameOf(agent)} is ready`,
				detail:
					agent.authed === true
						? `Found ${here} and signed in.`
						: agent.auth_hint
							? `Found ${here}. We couldn't tell if it's signed in. If it isn't, it asks when the session opens.`
							: `Found ${here}.`,
			};
		}
		case 'signed-out':
			return {
				title: `${nameOf(state.agent)} isn't signed in`,
				detail: `Found ${here}. Sign in here, or start anyway and sign in when it asks.`,
			};
		case 'none':
			return {
				title: `No coding agent ${here} yet`,
				detail: remote
					? 'Install one on the server, then check again.'
					: 'Install one in a terminal, then check again. Claude Code is a good first one.',
			};
		case 'unknown':
			return { title: "Couldn't check for a coding agent", detail: state.why };
	}
}

export function EngineRow({
	state: live,
	results,
	refresh,
	onChoose,
	remote,
	cwd,
	startOpen = false,
}: {
	state: EngineState;
	results: AgentDetectMap;
	refresh: () => void;
	onChoose: (agent: DetectedAgent) => void;
	remote: boolean;
	/** Where the sign-in runs. */
	cwd: string;
	startOpen?: boolean;
}) {
	// While checking again, keep what was on screen instead of blanking it.
	const settled = useRef<EngineState | null>(null);
	if (live.kind !== 'checking') settled.current = live;
	const state = live.kind === 'checking' ? (settled.current ?? live) : live;
	const again = live.kind === 'checking' && settled.current !== null;

	const [listOpen, setListOpen] = useState(startOpen);
	const [signIn, setSignIn] = useState<{ terminalId: string; name: string } | null>(null);
	const [note, setNote] = useState<string | null>(null);
	const headingRef = useRef<HTMLHeadingElement | null>(null);
	const listId = useId();

	// The button just pressed may be gone once the answer is in.
	// biome-ignore lint/correctness/useExhaustiveDependencies: they say when to look.
	useEffect(() => {
		if (settled.current && document.activeElement === document.body) headingRef.current?.focus();
	}, [state.kind, signIn]);

	// Leaving the page ends a sign-in nobody can see any more.
	const open = useRef<string | null>(null);
	open.current = signIn?.terminalId ?? null;
	useEffect(
		() => () => {
			if (open.current) closeTerminal(open.current);
		},
		[]
	);

	const check = () => {
		setNote(null);
		refresh();
	};
	const endSignIn = (after: string | null) => {
		if (signIn) closeTerminal(signIn.terminalId);
		setSignIn(null);
		setNote(after);
		refresh();
	};
	const startSignIn = async (agent: DetectedAgent) => {
		setNote(null);
		onChoose(agent);
		try {
			setSignIn({ terminalId: await openSignIn(agent, cwd), name: nameOf(agent) });
		} catch (err) {
			setNote(`Couldn't open the sign-in: ${honestRpcError(err)}`);
		}
	};

	const { title, detail } = words(state, remote);
	const agent = state.kind === 'ready' || state.kind === 'signed-out' ? state.agent : null;
	const known = agent ? ENGINES.find((e) => e.id === agent.id) : undefined;
	const wsl = firstAgentUnavailableText(ENGINE_IDS.map((id) => results[id]?.agent));
	const showList = listOpen && state.kind !== 'checking';
	return (
		<Row
			id="engine"
			number={1}
			done={state.kind === 'ready'}
			title={title}
			detail={detail}
			headingRef={headingRef}
			state={state.kind}
			aside={
				state.kind !== 'checking' && (
					<PanelButton
						kind="quiet"
						aria-expanded={showList}
						aria-controls={listId}
						onClick={() => setListOpen((o) => !o)}
					>
						{showList ? 'Hide the list' : agent ? 'Use another engine' : 'See every engine'}
					</PanelButton>
				)
			}
		>
			{state.kind === 'none' && !showList && ENGINES[0]?.install && (
				<Command text={ENGINES[0].install} />
			)}
			{signIn ? (
				<SignIn
					terminalId={signIn.terminalId}
					name={signIn.name}
					onClosed={(started) =>
						endSignIn(
							started ? null : `Couldn't start ${signIn.name}'s sign-in. Try it in a terminal.`
						)
					}
					onCancel={() => endSignIn(null)}
				/>
			) : (
				(state.kind === 'none' || state.kind === 'unknown' || state.kind === 'signed-out') && (
					<div className="mt-2 flex flex-wrap items-center gap-2">
						{state.kind === 'signed-out' && known?.signIn && (
							<PanelButton kind="outline" onClick={() => void startSignIn(state.agent)}>
								Sign in to {nameOf(state.agent)}
							</PanelButton>
						)}
						<PanelButton
							kind={state.kind === 'signed-out' ? 'quiet' : 'outline'}
							aria-disabled={again || undefined}
							onClick={() => !again && check()}
						>
							{again ? 'Checking…' : 'Check again'}
						</PanelButton>
						{state.kind === 'none' && !showList && ENGINES[0] && <Guide engine={ENGINES[0]} />}
					</div>
				)
			)}
			{note && (
				<p role="alert" className="pt-1 text-[13px] text-[var(--danger-text)]">
					{note}
				</p>
			)}
			{showList && (
				<div id={listId} className="flex flex-col gap-2">
					{wsl && <WslUnavailableNotice text={wsl} className="mt-2.5" />}
					<fieldset className={LIST} aria-label="Coding agents">
						{ENGINES.map((e) => (
							<EngineChoiceRow
								key={e.id}
								engine={e}
								results={results}
								checked={agent?.id === e.id}
								onChoose={onChoose}
							/>
						))}
						{agent?.id === CUSTOM_ENGINE && (
							<Choice
								name="first-run-engine"
								checked
								onChoose={() => {}}
								mark={<EngineLogo engineId={CUSTOM_ENGINE} size={18} />}
								title={agent.display}
								detail={agent.executable_path}
								mono
							/>
						)}
					</fieldset>
					<OtherProgram onUse={(path) => onChoose(customAgent(path))} />
				</div>
			)}
		</Row>
	);
}

function EngineChoiceRow({
	engine,
	results,
	checked,
	onChoose,
}: {
	engine: KnownEngine;
	results: AgentDetectMap;
	checked: boolean;
	onChoose: (agent: DetectedAgent) => void;
}) {
	const entry = results[engine.id];
	const here = entry?.status === 'detected' ? entry.agent : undefined;
	return (
		<div className="flex flex-col">
			<Choice
				testId={`first-run-engine-${engine.id}`}
				name="first-run-engine"
				checked={checked}
				disabled={!here}
				onChoose={() => here && onChoose(here)}
				mark={<EngineLogo engineId={engine.id} size={18} />}
				title={engine.name}
				detail={here?.version ? `${engine.about}, ${here.version}` : engine.about}
				aside={engineWords(entry)}
			/>
			{entry?.status === 'missing' && (
				<div className="flex flex-wrap items-center gap-2 pb-1.5 pl-[2.6rem] pr-3">
					{engine.install && <Command text={engine.install} small />}
					<Guide engine={engine} />
				</div>
			)}
			{entry?.status === 'unknown' && entry.error && (
				<p className="pb-1.5 pl-[2.6rem] pr-3 text-xs text-muted-foreground [overflow-wrap:anywhere]">
					{entry.error}
				</p>
			)}
		</div>
	);
}

function Guide({ engine }: { engine: KnownEngine }) {
	return (
		<button
			type="button"
			onClick={() => void openExternalUrl(engine.guide).catch(() => {})}
			className={`rounded-[var(--radius-xs)] text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground ${FOCUS}`}
		>
			{engine.name} guide
		</button>
	);
}

function Command({ text, small }: { text: string; small?: boolean }) {
	return (
		<div
			className={`flex min-w-0 max-w-full items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg-sunken)] py-1 pl-3 pr-1 ${small ? '' : 'mt-2 self-start'}`}
		>
			<code className="min-w-0 font-mono text-xs text-foreground [overflow-wrap:anywhere]">
				{text}
			</code>
			<button
				type="button"
				aria-label={`Copy ${text}`}
				onClick={() => void copyText(text, { successLabel: 'Copied' })}
				className={`h-6 flex-none rounded-[var(--radius-xs)] px-2 text-xs text-muted-foreground hover:bg-[var(--bg-raised)] hover:text-foreground ${FOCUS}`}
			>
				Copy
			</button>
		</div>
	);
}

/** A program that isn't on the search path: point at it. */
function OtherProgram({ onUse }: { onUse: (path: string) => void }) {
	const [path, setPath] = useState('');
	const [error, setError] = useState<string | null>(null);
	const id = useId();
	const use = () => {
		const p = path.trim();
		if (!/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(p)) {
			setError('Give the full path, starting with / or a drive letter.');
			return;
		}
		setError(null);
		onUse(p);
	};
	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={id} className={QUIET}>
				Is yours somewhere else? Give its full path.
			</label>
			<div className="flex gap-2">
				<input
					id={id}
					value={path}
					onChange={(e) => setPath(e.target.value)}
					onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && use()}
					placeholder="/usr/local/bin/my-agent"
					spellCheck={false}
					aria-describedby={error ? `${id}-error` : undefined}
					className={`h-8 min-w-0 flex-1 rounded-[var(--radius-sm)] border border-[var(--edge)] bg-[var(--bg-sunken)] px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground ${FOCUS}`}
				/>
				<PanelButton kind="outline" onClick={use}>
					Use it
				</PanelButton>
			</div>
			{error && (
				<p id={`${id}-error`} role="alert" className="text-xs text-[var(--danger-text)]">
					{error}
				</p>
			)}
		</div>
	);
}
