// Starting a conversation: create it, upload what was attached, and send the
// first message, so the person lands in one that is already running.
import {
	type AiAccount,
	projectGetActive,
	projectList,
	sessionCreate,
	sessionDelete,
} from '@/lib/tauri-cmd';
import { ChatWebSocketClient } from '@/lib/transport/chat-client';
import { type ClaudeStart, claudeStartOf, hostMode } from '@/lib/settings/claude-start';
import { readSettingsFile } from '@/lib/settings/client';

/** `code` as in docs/chat/spec.md §6.2; the message is for the person. */
export class StartError extends Error {
	constructor(
		readonly code: string,
		message: string
	) {
		super(message);
	}
}

/** Commands refuse with `session_<verb>: <code>: <message>`. */
export function toStartError(e: unknown): StartError {
	if (e instanceof StartError) return e;
	const text = e instanceof Error ? e.message : String(e);
	const m = /^(?:session_\w+: )?([a-z_]+): ([\s\S]+)$/.exec(text);
	return m ? new StartError(m[1], m[2]) : new StartError('unknown', text);
}

/** Send one message and wait until the server has it. Rejects with `unsent`
 *  when it is not known to have arrived. */
export function sendFirst(
	sessionId: string,
	text: string,
	attachmentIds: string[],
	waitMs = 20_000
): Promise<void> {
	return new Promise((resolve, reject) => {
		let done = false;
		let clientId = '';
		const finish = (error?: StartError) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			client.disconnect();
			if (error) reject(error);
			else resolve();
		};
		const unsent = () => finish(new StartError('unsent', 'The first message wasn’t sent.'));
		const client = new ChatWebSocketClient(
			sessionId,
			(m) => {
				if (m.type === 'ack' && m.client_id === clientId) finish();
				if (m.type === 'error' && m.client_id === clientId) {
					finish(new StartError(m.code, m.message ?? 'The first message was refused.'));
				}
			},
			({ state }) => {
				// Not while connecting or retrying: it ended for good.
				if (state === 'disconnected') unsent();
			}
		);
		const timer = setTimeout(unsent, waitMs);
		clientId = client.sendPrompt(text, attachmentIds);
		client.connect();
	});
}

export interface StartSettings {
	/** Conversations are turned on. */
	on: boolean;
	/** What one with Claude starts with, the mode by the host's name for it. */
	claude: Pick<ClaudeStart, 'model' | 'effort'> & { mode: string };
}

export async function startSettings(): Promise<StartSettings> {
	const say = (on: boolean, start: ClaudeStart): StartSettings => ({
		on,
		claude: { model: start.model, effort: start.effort, mode: hostMode(start.conversationMode) },
	});
	try {
		const { personal } = await readSettingsFile({ scope: 'personal', projectId: null });
		return say(personal.workspace?.conversations === true, claudeStartOf(personal.engines));
	} catch {
		// Can't tell from here: creating one says so. It asks first.
		return say(true, claudeStartOf(undefined));
	}
}

export async function startProjects(): Promise<{
	projects: { id: string; name: string; root: string }[];
	active: string | null;
}> {
	const [list, active] = await Promise.all([projectList(), projectGetActive().catch(() => null)]);
	return {
		projects: list.flatMap((p) =>
			p.root_path ? [{ id: p.id, name: p.display_name, root: p.root_path }] : []
		),
		active: active?.id ?? null,
	};
}

export interface StartOptions {
	engineId: string;
	projectId: string | null;
	cwd: string | null;
	model: string | null;
	/** `null`: the engine's usual one. */
	effort: string | null;
	mode: string;
	/** `null`: not asked, so the person's default. */
	account: AiAccount | null;
}

/** `ahead`: its first message is still being written. The engine gets ready
 *  meanwhile, and it is in no list yet. */
export async function create(o: StartOptions, ahead = false): Promise<string> {
	const session = await sessionCreate({
		engineId: o.engineId,
		mode: o.mode,
		...(o.projectId ? { projectId: o.projectId } : {}),
		...(o.cwd ? { cwd: o.cwd } : {}),
		...(o.model ? { model: o.model } : {}),
		...(o.effort ? { effort: o.effort } : {}),
		...(o.account ? { account: o.account } : {}),
		...(ahead ? { ahead } : {}),
	});
	return session.id;
}

/** Take back one that nothing was sent to. */
export function discardEmpty(sessionId: string): void {
	sessionDelete(sessionId).catch(() => {});
}
