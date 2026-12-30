// What the People page says about ending somebody's access: before it, and
// about what is left of it. Used by the list and by the page of one person.

import type { ServerPerson } from '@/lib/access/client';

export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listed = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/** Who goes on reading, and what: "Nkem and ada keep reading the 2 projects
 *  tobi shares". `null` when nothing is shared with anybody. */
export function readersLine(p: ServerPerson, verb: 'keep' | 'can'): string | null {
	const shared = p.sharedProjects.filter((s) => s.people.length > 0);
	if (shared.length === 0) return null;
	const names = [...new Set(shared.flatMap((s) => s.people))];
	const who = names.length > 3 ? count(names.length, 'person', 'people') : listed.format(names);
	const reads = verb === 'can' ? 'can still read' : `keep${names.length === 1 ? 's' : ''} reading`;
	const what = shared.length === 1 ? shared[0].name : `the ${shared.length} projects`;
	return `${who} ${reads} ${what}${shared.length === 1 ? ', which' : ''} ${p.username} shares`;
}

/** What ending does, one line for each thing they have. */
export function whatEnds(p: ServerPerson): { what: string; more: string }[] {
	const name = p.username;
	const lines = [
		{
			what: `${name} is signed out everywhere`,
			more: `In every browser${p.devices > 0 ? `, and on ${count(p.devices, 'paired device')}` : ''}. Their password stops working for good.`,
		},
		{
			what: `Everything running for ${name} stops`,
			more: 'Terminals, conversations and agents. Unsaved work in them can be lost.',
		},
		{
			what: 'Their scheduled agents are switched off',
			more: 'They stay off, also if you bring them back, until somebody turns them on.',
		},
		{
			what: 'Their saved keys and AI sign-ins are removed from the server',
			more: 'They belong to them, so nobody inherits them. Keys that everyone here uses stay.',
		},
		{
			what: `Everything others shared with ${name} ends`,
			more: p.isAdmin
				? 'They’re no longer an owner of this server either. Neither comes back by itself.'
				: 'It doesn’t come back by itself.',
		},
		{
			what: 'Their spending limit counts as zero',
			more: 'Nothing more can be spent for them while their access is off.',
		},
	];
	const [invites, links] = [p.pendingInvites, p.outsideLinks];
	if (invites > 0)
		lines.push({
			what: invites === 1 ? 'Their invite is cancelled' : `Their ${invites} invites are cancelled`,
			more: 'Nobody can join with one any more.',
		});
	if (links > 0)
		lines.push({
			what:
				links === 1 ? 'Their outside link is paused' : `Their ${links} outside links are paused`,
			more: 'Nobody can open a file with one, and they don’t start again by themselves.',
		});
	const readers = readersLine(p, 'keep');
	if (readers)
		lines.push({
			what: readers,
			more: 'Nobody can change anything or run agents there while their access is off.',
		});
	return lines;
}

/** The parts of an ending that weren't seen to happen. */
export function notFinished(p: ServerPerson): string[] {
	if (p.state !== 'ended') return [];
	return [
		...(p.workStopped ? [] : ['Some of their work may still be running.']),
		...(p.keysRemoved
			? []
			: ['Some of their saved keys and AI sign-ins may still be on the server.']),
		...(p.agentsOff ? [] : ['Some of their scheduled agents may still be switched on.']),
	];
}
