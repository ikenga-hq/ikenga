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
}

export const useLeaveAsk = create<State>(() => ({ ask: null, hosts: 0, reply: () => {} }));

function put(ask: LeaveAsk): Promise<LeaveAnswer> {
	if (useLeaveAsk.getState().hosts === 0) return Promise.resolve(null);
	return new Promise((resolve) => {
		useLeaveAsk.setState({
			ask,
			reply: (a) => {
				useLeaveAsk.setState({ ask: null, reply: () => {} });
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

/**
 * Whether the person lets the app go. Things can start while the question is
 * up, so it looks again after the answer, and asks again if there is more.
 */
async function mayLeave(how: Leaving): Promise<boolean> {
	let agreed: Around | null = null;
	let problems: NotSaved[] = [];
	for (;;) {
		const around = await lookAround();
		if (problems.length === 0) {
			if (isNothing(around)) return true;
			if (agreed && isNoMore(around, agreed)) return true;
		}
		const answer = await put({ how, around, problems, more: agreed !== null });
		if (answer === null) return false;
		problems = answer === 'save' ? await saveAll() : [];
		// A file that isn't, after Save, is asked about again.
		agreed =
			problems.length > 0
				? null
				: answer === 'save'
					? { ...around, unsaved: [], lost: [] }
					: around;
	}
}

let leaving = false;

/** Ask, then do `go`. One at a time: a second try leaves the first to it. */
async function leave(how: Leaving, go: () => Promise<void>): Promise<boolean> {
	if (leaving) return false;
	leaving = true;
	try {
		if (!(await mayLeave(how))) return false;
		await writeDown();
		await go();
		return true;
	} finally {
		leaving = false;
	}
}

/** What is otherwise written a moment later. */
async function writeDown(): Promise<void> {
	const { useTerminalStore } = await import('@/terminal/session-store');
	await useTerminalStore
		.getState()
		.persistToDb()
		.catch((e) => console.warn('[quit] could not write the terminal list', e));
}

/** An update that waits to be put in place when the app goes (Windows). */
let onQuit: (() => Promise<void>) | null = null;
export const setInstallOnQuit = (install: (() => Promise<void>) | null): void => {
	onQuit = install;
};

export async function quit(): Promise<void> {
	if (leaving) return;
	const left = await leave('quit', async () => {
		// It ends the app itself. If it can't, the person still quits.
		await onQuit?.().catch((e) => console.warn('[quit] the update was not installed', e));
		await quitGo(false);
	});
	if (!left) await quitStay();
}

/** Restart, or do what restarts it: `false` when the person stays. */
export const restart = (go: () => Promise<void> = () => quitGo(true)): Promise<boolean> =>
	leave('restart', go);

/** Rust wants the question asked: the window's close button, or the Mac's menu. */
export async function onAsked(seq: number, canShow: boolean): Promise<void> {
	// Say nothing when it can't be shown: Rust then asks with a system box.
	if (!canShow || useLeaveAsk.getState().hosts === 0) return;
	await quitHeard(seq);
	if (!leaving) await quit();
}
