// Leaving the app: quitting it, or restarting it for an update or
// a restored backup. One question
// about everything that would end and everything unsaved, and none when there
// is nothing. Rust holds the door meanwhile (`src-tauri/src/quit.rs`).

import { create } from 'zustand';
import { quitGo, quitHeard, quitStay } from '@/lib/tauri-cmd';
import { type Around, isNoMore, isNothing, lookAround } from './look';
import { askOtherWindows, type NotSaved, saveHere } from './windows';

export type Leaving = 'quit' | 'restart';

export interface LeaveAsk {
	how: Leaving;
	around: Around;
	/** Why saving failed, file by file. Nothing was ended. */
	problems: NotSaved[];
	/** More started, or changed, since the last answer. */
	more: boolean;
}

export type LeaveAnswer = 'save' | 'leave' | null;

interface State {
	ask: LeaveAsk | null;
	/** Set while the dialog is in the page. */
	hosts: number;
	reply: (a: LeaveAnswer) => void;
	/** Files being saved on the way out. `null`: none. */
	saving: string[] | null;
	/** Stay after all, while they are. */
	cancel: () => void;
}

const REST = { ask: null, saving: null, reply: () => {}, cancel: () => {} };

export const useLeaveAsk = create<State>(() => ({ ...REST, hosts: 0 }));

/** One try to leave. What a try that isn't `now` finds out late does nothing. */
interface Try {
	/** When its last step began: looking, saving, going. */
	since: number;
}
let now: Try | null = null;

/** How long a step without a question on the screen may take before Rust is
 *  left to ask with its own box. */
const STEP_MS = 10_000;

const step = (t: Try): void => {
	t.since = Date.now();
};

function put(ask: LeaveAsk): Promise<LeaveAnswer> {
	if (useLeaveAsk.getState().hosts === 0) return Promise.resolve(null);
	return new Promise((resolve) => {
		useLeaveAsk.setState({
			ask,
			reply: (a) => {
				useLeaveAsk.setState(REST);
				resolve(a);
			},
		});
	});
}

const saveAll = async (): Promise<NotSaved[]> => {
	const here = await saveHere();
	const there = await askOtherWindows(true).catch(() => ({ problems: [], silent: true }));
	const silent = there.silent
		? [{ name: 'Another window', why: 'It didn’t say whether its files are saved.' }]
		: [];
	return [...here, ...there.problems, ...silent];
};

/** Save, with that on the screen. `null`: the person stays after all. */
function saving(names: string[]): Promise<NotSaved[] | null> {
	return new Promise((resolve) => {
		const done = (problems: NotSaved[] | null) => {
			if (useLeaveAsk.getState().cancel === cancel) useLeaveAsk.setState(REST);
			resolve(problems);
		};
		const cancel = () => done(null);
		useLeaveAsk.setState({ saving: names, cancel });
		void saveAll().then(done);
	});
}

/**
 * Whether the person lets the app go. Things can start while the question is
 * up, so it looks again after the answer, and asks again if there is more.
 */
async function mayLeave(how: Leaving, t: Try): Promise<boolean> {
	let agreed: Around | null = null;
	let problems: NotSaved[] = [];
	for (;;) {
		step(t);
		const around = await lookAround();
		if (t !== now) return false;
		if (problems.length === 0) {
			if (isNothing(around)) return true;
			if (agreed && isNoMore(around, agreed)) return true;
		}
		const answer = await put({ how, around, problems, more: agreed !== null });
		if (answer === null || t !== now) return false;
		problems = [];
		if (answer === 'save') {
			step(t);
			const left = await saving(around.unsaved);
			if (left === null || t !== now) return false;
			problems = left;
		}
		// A file that isn't, after Save, is asked about again.
		agreed =
			problems.length > 0
				? null
				: answer === 'save'
					? { ...around, unsaved: [], lost: [] }
					: around;
	}
}

type Left = 'left' | 'stayed' | 'overtaken';

/** Ask, then do `go`. One at a time: a second try leaves the first to it. */
async function leave(how: Leaving, go: () => Promise<void>): Promise<Left> {
	if (now) return 'overtaken';
	const t: Try = { since: Date.now() };
	now = t;
	try {
		if (!(await mayLeave(how, t))) return t === now ? 'stayed' : 'overtaken';
		step(t);
		await writeDown();
		if (t !== now) return 'overtaken';
		await go();
		return 'left';
	} finally {
		if (t === now) now = null;
	}
}

/** It must keep nobody in. */
const WRITE_MS = 3000;

/** What is otherwise written a moment later. */
async function writeDown(): Promise<void> {
	const { useTerminalStore } = await import('@/terminal/session-store');
	const written = useTerminalStore
		.getState()
		.persistToDb()
		.catch((e) => console.warn('[quit] could not write the terminal list', e));
	await Promise.race([written, new Promise((resolve) => setTimeout(resolve, WRITE_MS))]);
}

/** An update that waits to be put in place when the app goes (Windows). */
let onQuit: (() => Promise<void>) | null = null;
export const setInstallOnQuit = (install: (() => Promise<void>) | null): void => {
	onQuit = install;
};

export async function quit(): Promise<void> {
	const left = await leave('quit', async () => {
		// It ends the app itself. If it can't, the person still quits.
		await onQuit?.().catch((e) => console.warn('[quit] the update was not installed', e));
		await quitGo(false);
	});
	if (left === 'stayed') await quitStay();
}

/** Restart, or do what restarts it: `false` when the person stays. */
export const restart = async (go: () => Promise<void> = () => quitGo(true)): Promise<boolean> =>
	(await leave('restart', go)) === 'left';

/** Rust wants the question asked: the window's close button, or the Mac's menu.
 *  Without an answer from here it asks with a system box. */
export async function onAsked(seq: number, canShow: boolean): Promise<void> {
	const { hosts, ask } = useLeaveAsk.getState();
	if (!canShow || hosts === 0) return;
	if (now && !ask && Date.now() - now.since > STEP_MS) {
		// Stuck, on a drive that doesn't answer perhaps. The box has it from
		// here, and whatever this one still finds out does nothing.
		now = null;
		useLeaveAsk.setState(REST);
		return;
	}
	await quitHeard(seq);
	await quit();
}
