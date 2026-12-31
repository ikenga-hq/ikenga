// Start a conversation: where, with what, and the first message
// (docs/chat/design, `#create`). It exists once that message is sent.
import { ArrowLeft, ChevronDown, Info, Lock, ShieldOff } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';

import { useAccountChoice } from '@/components/ai-accounts/use-account-choice';
import { cn } from '@/components/ui/utils';
import { type AccessStatus, accessStatus } from '@/lib/access/client';
import { TIER_WORDS } from '@/lib/access/words';
import { agentUnavailableText } from '@/lib/agent-unavailable';
import { serviceOf, usableKey } from '@/lib/ai-accounts';
import { useAiAccounts } from '@/lib/queries/ai-accounts';
import { type AiAccount, type DetectedAgent, detectAgents } from '@/lib/tauri-cmd';
import type { NewConversationProps } from './contract';
import {
	clearDraft,
	getDraft,
	holdAgain,
	NEW,
	readyFiles,
	restoreDraft,
	uploadHeld,
} from './drafts';
import { EngineMenu } from './engine-menu';
import { ENGINES, SIGN_IN } from './engines';
import { MessageBox, useAboveKeyboard } from './message-box';
import { loosens, modeName, NOT_FROM_HERE, SKIP } from './modes';
import { Btn, EngineMark, engineName } from './parts';
import { SeeSpending, ShowSpending } from './spending';
import {
	create,
	discardEmpty,
	type StartOptions,
	type StartSettings,
	sendFirst,
	startProjects,
	startSettings,
	toStartError,
} from './start';

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

const notSignedIn = (program: string) =>
	`You’re not signed in to ${program} here. Choose the shared key, or sign in from Settings, AI accounts.`;

/** The host takes one back that nothing was sent to for ten minutes. */
const SPARE_MS = 9 * 60_000;
/** Settings are often changed one after the other. */
const SETTLED_MS = 400;

type Projects = Awaited<ReturnType<typeof startProjects>>['projects'];

/** Why no engine can be used, from what detection found. */
function noEngine(
	found: DetectedAgent[],
	canUse: (a: DetectedAgent) => unknown
): { title: string; detail: string } | null {
	const known = found.filter((a) => a.id in ENGINES);
	if (known.some(canUse)) return null;
	const unchecked = known.find((a) => a.unavailable);
	if (unchecked) {
		return {
			title: `Couldn’t check for ${engineName(unchecked.id)}`,
			detail: agentUnavailableText(unchecked) ?? '',
		};
	}
	if (known.length > 0) {
		const { id, auth_hint } = known[0];
		const command = SIGN_IN[id];
		return {
			title: `${engineName(id)} isn’t signed in`,
			detail:
				auth_hint ??
				`Run ${command} in a terminal on the computer that runs Ikenga, sign in, then check again.`,
		};
	}
	return {
		title: 'No engine is installed',
		detail:
			'Conversations need Claude Code, OpenCode or Codex on the computer that runs Ikenga. Install one there, then check again.',
	};
}

/** Why this device or person can't start one, in plain words. */
function cannotStart(status: AccessStatus | null): string | null {
	if (!status) return null;
	if (status.share) return 'Not available in a shared project.';
	if (status.caps.includes('dispatch')) return null;
	return status.credential.via === 'device'
		? `This device is set to ${TIER_WORDS[status.credential.tier].label}.`
		: 'You can read here, not send.';
}

export function NewConversation({
	touch = false,
	projectId,
	onCreated,
	onCancel,
	onShowSpending,
}: NewConversationProps) {
	const id = useId();
	const foot = useRef<HTMLElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const [on, setOn] = useState<boolean | null>(null);
	const [set, setSet] = useState<StartSettings['claude'] | null>(null);
	const [found, setFound] = useState<DetectedAgent[] | null>(null);
	const [checkFailed, setCheckFailed] = useState<string | null>(null);
	const [status, setStatus] = useState<AccessStatus | null>(null);
	/** Who this is has been asked, whatever came of it. */
	const [asked, setAsked] = useState(false);
	const [projects, setProjects] = useState<Projects>([]);
	const [project, setProject] = useState<string | null>(null);
	const [picked, setPicked] = useState<string | null>(null);
	/** Chosen here. `null`: as the settings say. */
	const [ownModel, setModel] = useState<string | null>(null);
	const [effort, setEffort] = useState<string | null>(null);
	const [ownMode, setMode] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<{ code: string; message: string } | null>(null);
	useAboveKeyboard(foot, touch);

	const mounted = useRef(true);
	/** Made, but nothing was sent to it: its message is being written, or was
	 *  refused. Used again, or taken back. */
	const spare = useRef<{ sessionId: string; made: string; at: number } | null>(null);
	const making = useRef<Promise<void>>(Promise.resolve());
	/** When somebody began to write, or wrote again after a long break. */
	const [wrote, setWrote] = useState(0);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			if (spare.current) {
				discardEmpty(spare.current.sessionId);
				holdAgain(NEW);
			}
			spare.current = null;
		};
	}, []);

	const check = useCallback(() => {
		setFound(null);
		setCheckFailed(null);
		startSettings().then((x) => {
			if (!mounted.current) return;
			setSet(x.claude);
			setOn(x.on);
		});
		detectAgents().then(
			(x) => mounted.current && setFound(x),
			(e) => mounted.current && setCheckFailed(toStartError(e).message)
		);
	}, []);
	useEffect(() => {
		check();
		accessStatus()
			.then(
				(s) => mounted.current && setStatus(s),
				// The server decides; this only explains.
				() => {}
			)
			.finally(() => mounted.current && setAsked(true));
		startProjects().then(
			(p) => {
				if (!mounted.current) return;
				setProjects(p.projects);
				setProject((was) => was ?? projectId ?? p.active);
			},
			// Without projects it starts in the home folder.
			() => {}
		);
	}, [check, projectId]);

	const where = projects.find((p) => p.id === project);
	const accounts = useAiAccounts((found ?? []).some((a) => serviceOf(a.id)));
	const keyFor = (id: string) => {
		const service = serviceOf(id);
		return service && usableKey(accounts.data, service.id);
	};
	// A shared key needs no sign-in of one's own.
	const canUse = (a: DetectedAgent) => !a.unavailable && (a.authed !== false || keyFor(a.id));
	const usable = (found ?? []).filter((a) => a.id in ENGINES && canUse(a));
	const engine = (usable.find((a) => a.id === picked) ?? usable[0])?.id ?? 'claude-code';
	const who = engineName(engine);
	const service = serviceOf(engine);
	const paid = useAccountChoice(service?.id ?? null);
	const signedOut =
		paid.account === 'own' && found?.find((a) => a.id === engine)?.authed === false
			? notSignedIn(who)
			: null;

	const mayLoosen = !status || status.caps.includes('approve');
	const modeBlocked = (m: string) => {
		if (loosens(m) && !mayLoosen) {
			return 'Needs permission to approve, which you don’t have here.';
		}
		const linked = status?.credential.via === 'device';
		return m === SKIP && linked ? NOT_FROM_HERE : null;
	};
	// The settings are the owner's, for Claude. A mode this device may not choose isn't
	// chosen for it either.
	const usual = engine === 'claude-code' ? set : null;
	const notHere = usual && ownMode === null ? modeBlocked(usual.mode) : null;
	const model = ownModel ?? usual?.model ?? null;
	const mode = ownMode ?? (usual && !notHere ? usual.mode : 'default');
	const ready = found && on !== null && (asked || !usual || !loosens(usual.mode));

	const options: StartOptions = {
		engineId: engine,
		projectId: where?.id ?? null,
		cwd: where?.root ?? null,
		model,
		effort,
		mode,
		account: paid.account,
	};
	const made = JSON.stringify(options);
	/** Take back the one there is, unless it is as asked for now. */
	const dropOther = () => {
		const was = spare.current;
		if (!was || (was.made === made && Date.now() - was.at < SPARE_MS)) return;
		discardEmpty(was.sessionId);
		spare.current = null;
		holdAgain(NEW);
	};

	const denied = cannotStart(status);
	// Claude is slow to start, and so are its tools, so that begins while the
	// message is written. On a shared key it is told how much with it.
	const early =
		wrote > 0 &&
		engine === 'claude-code' &&
		paid.account !== 'shared' &&
		Boolean(ready && on) &&
		!signedOut &&
		!denied &&
		!busy;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `made` says all of it
	useEffect(() => {
		if (!early) return;
		const timer = setTimeout(() => {
			// One after the other, so that none is left behind.
			making.current = making.current.then(async () => {
				dropOther();
				if (spare.current) return;
				const sessionId = await create(options, true);
				if (mounted.current) spare.current = { sessionId, made, at: Date.now() };
				else discardEmpty(sessionId);
			});
			// Pressing Start says what is wrong.
			making.current = making.current.catch(() => {});
		}, SETTLED_MS);
		return () => clearTimeout(timer);
	}, [early, made, wrote]);

	const start = async (text: string) => {
		setBusy(true);
		setError(null);
		try {
			await making.current;
			dropOther();
			const sessionId = spare.current?.sessionId ?? (await create(options));
			spare.current = null;
			const keep = () => {
				if (mounted.current) spare.current = { sessionId, made, at: Date.now() };
				else discardEmpty(sessionId);
			};
			if (!(await uploadHeld(NEW, sessionId))) {
				keep();
				setError({
					code: 'files',
					message: 'Some files couldn’t be attached. Press Start to go on without them.',
				});
				return;
			}
			const files = readyFiles(getDraft(NEW));
			try {
				await sendFirst(
					sessionId,
					text,
					files.flatMap((f) => (f.attachmentId ? [f.attachmentId] : []))
				);
			} catch (e) {
				if (toStartError(e).code !== 'unsent') {
					keep();
					throw e;
				}
				// It exists, and may even be running. Go there with the message as a
				// draft, where the person can see which.
				restoreDraft(sessionId, text, files);
			}
			clearDraft(NEW);
			setWrote(0);
			if (mounted.current) onCreated(sessionId);
		} catch (e) {
			const refused = toStartError(e);
			if (refused.code === 'disabled') setOn(false);
			setError({ code: refused.code, message: refused.message });
		} finally {
			if (mounted.current) setBusy(false);
		}
	};

	const missing = found && !accounts.isLoading ? noEngine(found, canUse) : null;
	const stopped: { title: string; detail: string; again?: boolean; icon?: ReactNode } | null =
		on === false
			? {
					title: 'Conversations are turned off',
					detail: 'Turn them on in Settings to start one here.',
					again: true,
				}
			: denied
				? {
						title: 'You can’t start a conversation here',
						detail: denied,
						icon: <Lock aria-hidden="true" />,
					}
				: checkFailed
					? { title: 'Couldn’t check for engines', detail: checkFailed, again: true }
					: missing
						? { ...missing, again: true }
						: null;

	return (
		<section
			className={cn('cvw-new', touch && 'cvw-touch')}
			aria-labelledby={`${id}t`}
			aria-busy={busy}
		>
			<header>
				{onCancel && (
					<Btn look="icon" aria-label="Back" onClick={onCancel}>
						<ArrowLeft aria-hidden="true" />
					</Btn>
				)}
				<h2 id={`${id}t`}>New conversation</h2>
			</header>
			<div className="scroll">
				{stopped ? (
					<div className="form" role="status">
						<h3>{stopped.title}</h3>
						<p className="about">
							{stopped.icon}
							{stopped.detail}
						</p>
						{stopped.again && <Btn onClick={check}>Check again</Btn>}
					</div>
				) : (
					<div className="form">
						<h3>What needs doing{where && !touch ? ` in ${where.name}` : ''}?</h3>
						<p className="about">
							{who} works on the computer that runs Ikenga, so you can close this and come back to
							it.
						</p>
						<label>
							<span>Project</span>
							<span className="pick">
								<select
									value={where?.id ?? ''}
									disabled={busy}
									onChange={(e) => setProject(e.target.value)}
								>
									<option value="">No project (home folder)</option>
									{projects.map((p) => (
										<option key={p.id} value={p.id}>
											{p.name}
										</option>
									))}
								</select>
								<ChevronDown aria-hidden="true" />
							</span>
						</label>
						<label>
							<span>Engine</span>
							<span className="pick marked">
								<EngineMark engine={engine} />
								<select
									value={found ? engine : ''}
									disabled={busy || !found}
									aria-describedby={`${id}e`}
									onChange={(e) => {
										setPicked(e.target.value);
										setModel(null);
										setEffort(null);
										setMode(null);
									}}
								>
									{!found && <option value="">Checking…</option>}
									{usable.map((a) => (
										<option key={a.id} value={a.id}>
											{engineName(a.id)}
										</option>
									))}
								</select>
								<ChevronDown aria-hidden="true" />
							</span>
							<small id={`${id}e`}>You can continue with another one later.</small>
						</label>
						{paid.offered && (
							<label>
								<span>Runs on</span>
								<span className="pick">
									<select
										value={paid.account ?? undefined}
										disabled={busy}
										aria-describedby={`${id}a`}
										onChange={(e) => {
											paid.choose(e.target.value as AiAccount);
											// OpenCode has other models on each.
											if (service?.id === 'openrouter') setModel(null);
										}}
									>
										{paid.options.map((o) => (
											<option key={o.value} value={o.value}>
												{o.label}
											</option>
										))}
									</select>
									<ChevronDown aria-hidden="true" />
								</span>
								<small id={`${id}a`} role="status">
									{signedOut ?? paid.about}
								</small>
							</label>
						)}
					</div>
				)}
			</div>
			{!stopped && (
				<footer ref={foot} className={cn('cvw-foot', touch && 'cvw-touch')}>
					<div className="in">
						{mode === SKIP && (
							<div className="cvw-skips" role="note">
								<ShieldOff aria-hidden="true" />
								<span>
									{who} will run everything here without asking
									{ownMode === null && ', as you set in Settings'}.
								</span>
								<Btn off={busy} onClick={() => setMode('default')}>
									Ask first
								</Btn>
							</div>
						)}
						<MessageBox
							draftId={NEW}
							sessionId={null}
							root={where?.root ?? null}
							foot={foot}
							input={input}
							touch={touch}
							label={`First message to ${who}`}
							placeholder={`What should ${who} do?`}
							tools={
								<EngineMenu
									engine={engine}
									cwd={where?.root ?? null}
									account={paid.account}
									model={model}
									canSetModel={ENGINES[engine]?.setModel ?? false}
									onModel={setModel}
									effort={effort}
									efforts={ENGINES[engine]?.efforts ?? []}
									usualEffort={usual?.effort}
									onEffort={setEffort}
									mode={mode}
									modes={ENGINES[engine]?.modes ?? []}
									modeBlocked={modeBlocked}
									onMode={setMode}
									touch={touch}
									disabled={busy}
								/>
							}
							send="Start"
							main
							personOnly={mode === SKIP}
							blocked={!ready ? 'Still checking which engines are here.' : signedOut}
							busy={busy}
							keys="Enter to start, Shift+Enter for a new line"
							onWriting={() => setWrote((at) => (Date.now() - at < SPARE_MS ? at : Date.now()))}
							onSend={(text) => void start(text)}
						/>
						{notHere && usual && (
							<p className="cvw-hint" role="note">
								<Lock aria-hidden="true" />
								<span>
									Asks first here. Your setting “{modeName(usual.mode)}” isn’t used:{' '}
									{lower(notHere)}
								</span>
							</p>
						)}
						{error && (
							<p className="cvw-hint bad" role="alert">
								<Info aria-hidden="true" />
								<span>{error.message}</span>
								<ShowSpending value={onShowSpending ?? null}>
									<SeeSpending code={error.code} />
								</ShowSpending>
							</p>
						)}
					</div>
				</footer>
			)}
		</section>
	);
}
