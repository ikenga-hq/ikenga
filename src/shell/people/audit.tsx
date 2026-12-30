// Settings › Audit log: who did what, from where and when, newest first.
//
// - The server decides what the reader sees; the page opens on all of it.
// - A project is asked of the server. The other filters and the search look only
//   at the entries that are loaded, and the page says so.
// - An export is made by the server: every entry that matches, loaded or not.
// - What isn't recorded is said here too (`Gaps`), so that a missing entry isn't
//   read as "it didn't happen".

import { Search } from 'lucide-react';
import { type ReactNode, useCallback, useId, useMemo, useRef, useState } from 'react';

import { FloatingToastChip } from '@/components/ui/floating-toast-chip';
import { PanelButton } from '@/components/ui/panel-button';
import { cn } from '@/components/ui/utils';
import {
	type AccessStatus,
	accessAuditExport,
	accessAuditList,
	accessAuditReseal,
	parseAccessError,
} from '@/lib/access/client';
import { personOnly } from '@/lib/person-only';
import { isBrowserHost, isTauri } from '@/lib/transport';
import { save as saveDialog } from '@/lib/transport/dialog-shim';
import { PageAction } from '@/shell/settings/header';
import { Choice, SELECT, SettingsBody, SettingsCard } from '@/shell/settings/section';

import {
	type AuditPage,
	type AuditRow,
	auditReadReason,
	byDay,
	canReseal,
	devicesIn,
	exportFileName,
	exportFilter,
	isFiltered,
	LOG_KINDS,
	type LogFilter,
	matches,
	NO_FILTER,
	type Option,
	olderAdded,
	peopleIn,
	projectFilter,
	refreshed,
} from './audit-model';
import { inWords, from, who } from './audit-words';
import { D05_FOCUS } from './focus';
import { useAccessStatus, useTabProject } from './members-model';
import {
	CELL,
	CELL_QUIET,
	ConfirmDialog,
	EmptyCard,
	FIELD,
	ListLoading,
	Note,
	notDone,
	ROW,
	Table,
	whyFailed,
} from './parts';
import { type Loaded, useLoaded } from './use-loaded';
import { clock } from './when';

const PAGE = 200;

const entries = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'entry' : 'entries'}`;

export function AuditTab({ kind = 'all' }: { kind?: LogFilter['kind'] } = {}) {
	const root = useRef<HTMLDivElement>(null);
	const { status, read: statusRead } = useAccessStatus();
	const { projectId, projectName } = useTabProject();
	const [oneProject, setOneProject] = useState(false);
	const [filter, setFilter] = useState<LogFilter>({ ...NO_FILTER, kind });
	const [older, setOlder] = useState<{ busy: boolean; error: string | null }>({
		busy: false,
		error: null,
	});
	const [exporting, setExporting] = useState(false);
	const [exportError, setExportError] = useState<string | null>(null);
	const [toast, setToast] = useState<string | null>(null);
	const end = useRef<HTMLParagraphElement>(null);

	const noReading = auditReadReason(status);
	const base = useMemo(
		() => (status ? projectFilter(status, oneProject ? projectId : null) : {}),
		[status, oneProject, projectId]
	);
	const key = status && !noReading ? JSON.stringify(base) : null;
	const loaded = useRef<{ key: string | null; page: AuditPage | null }>({ key: null, page: null });
	const log = useLoaded<AuditPage>(key, async () => {
		const kept = loaded.current.key === key ? loaded.current.page : null;
		return refreshed(kept, (await accessAuditList(base, undefined, PAGE)) as AuditPage);
	});
	loaded.current = { key, page: log.data };

	const rows = log.data?.rows ?? [];
	const shown = useMemo(() => rows.filter((r) => matches(r, filter)), [rows, filter]);
	const damagedAt = status?.store === 'degraded' ? (status.brokenAtSeq ?? null) : null;
	const busy = log.loading || older.busy;

	const refresh = async () => {
		setOlder({ busy: false, error: null });
		await Promise.all([statusRead.reload(), log.reload()]);
	};

	const loadOlder = async () => {
		const before = log.data?.nextBefore;
		if (!before || busy) return;
		setOlder({ busy: true, error: null });
		try {
			const page = (await accessAuditList(base, before, PAGE)) as AuditPage;
			if (loaded.current.key !== key) return setOlder({ busy: false, error: null });
			log.patch((kept) => (kept.nextBefore === before ? olderAdded(kept, page) : kept));
			setOlder({ busy: false, error: null });
			// The button goes with the last page; focus stays where it was.
			if (page.nextBefore === null) requestAnimationFrame(() => end.current?.focus());
		} catch (e) {
			setOlder({ busy: false, error: whyFailed(parseAccessError(e)) });
		}
	};

	const exportLog = useCallback(async () => {
		const wanted = exportFilter(base, filter);
		const name = exportFileName(Date.now());
		setExporting(true);
		setExportError(null);
		try {
			// Only the desktop names a path; elsewhere the browser saves the file.
			if (isTauri() && canReseal(status)) {
				const path = await saveDialog({
					title: 'Export the audit log',
					defaultPath: name,
					filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
				});
				if (!path) return;
				const r = await accessAuditExport(wanted, path);
				// As the server counted them, never what this page shows.
				const n = 'rows' in r && typeof r.rows === 'number' ? entries(r.rows) : 'the log';
				setToast(`Exported ${n} to ${'path' in r ? r.path : path}`);
			} else {
				const r = await accessAuditExport(wanted);
				if (!('jsonl' in r)) throw new Error('the answer had no entries in it');
				download(r.jsonl, name);
				// The first line describes the export.
				const n = Math.max(0, r.jsonl.split('\n').filter(Boolean).length - 1);
				setToast(`Exported ${r.truncated ? 'the newest ' : ''}${entries(n)} to ${name}`);
			}
			// The export is an entry as well.
			void log.reload();
		} catch (e) {
			setExportError(whyFailed(parseAccessError(e)));
		} finally {
			setExporting(false);
		}
	}, [base, filter, status, log.reload]);

	const state = noReading
		? 'forbidden'
		: log.data
			? rows.length === 0
				? 'empty'
				: 'rows'
			: log.error || (statusRead.error && !status)
				? 'unavailable'
				: 'loading';
	const narrowed = isFiltered(filter) || oneProject;

	return (
		<div
			ref={root}
			data-state="audit"
			data-setting="audit"
			data-audit={state}
			data-store={damagedAt === null ? 'ok' : 'degraded'}
			className={D05_FOCUS}
		>
			{(state === 'rows' || state === 'empty') && (
				<PageAction near={root}>
					<div className="flex items-center gap-2">
						<PanelButton kind="quiet" disabled={busy} onClick={() => void refresh()}>
							{log.loading ? 'Refreshing…' : 'Refresh'}
						</PanelButton>
						<PanelButton kind="outline" disabled={exporting} onClick={() => void exportLog()}>
							{exporting ? 'Exporting…' : narrowed ? 'Export all that match' : 'Export all'}
						</PanelButton>
					</div>
				</PageAction>
			)}
			<SettingsBody>
				{damagedAt !== null && !noReading && (
					<Damaged seq={damagedAt} status={status} onRepaired={refresh} onDone={setToast} />
				)}
				{exportError && (
					<Note tone="failed" title="The log wasn’t exported">
						{exportError}
					</Note>
				)}
				{noReading && (
					<Note tone="info" title="You can’t open the audit log here" data-audit-reason="">
						{noReading}
					</Note>
				)}
				{state === 'loading' && (
					<ListLoading what="the audit log" slow={log.slow || statusRead.slow} />
				)}
				{!noReading && <ReadFailed log={status ? log : statusRead} />}
				{log.data && (
					<>
						<Filters
							rows={rows}
							filter={filter}
							onFilter={setFilter}
							project={oneProject}
							projectName={projectName}
							onProject={(one) => {
								setOneProject(one);
								setOlder({ busy: false, error: null });
								setFilter((f) => ({ ...f, who: 'all', device: 'all' }));
							}}
							t1={status?.tier === 't1'}
						/>
						<Entries
							rows={shown}
							loadedRows={rows.length}
							more={log.data.nextBefore !== null}
							project={oneProject ? projectName : null}
							onClear={isFiltered(filter) ? () => setFilter(NO_FILTER) : null}
						/>
						{rows.length > 0 && (
							<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
								{log.data.nextBefore !== null && (
									<PanelButton
										kind="outline"
										aria-disabled={busy || undefined}
										onClick={() => void loadOlder()}
									>
										{older.busy ? 'Loading…' : 'Load older entries'}
									</PanelButton>
								)}
								<p
									ref={end}
									tabIndex={-1}
									role="status"
									className="m-0 text-xs text-muted-foreground outline-none"
								>
									{log.data.nextBefore !== null
										? `The newest ${rows.length.toLocaleString()} are loaded. Filters and search look only at those.`
										: `All ${entries(rows.length)} are loaded.`}
								</p>
							</div>
						)}
						{older.error && (
							<Note tone="failed" title="Couldn’t load older entries">
								{older.error}
							</Note>
						)}
					</>
				)}
				{log.data && <Gaps />}
			</SettingsBody>
			{toast && (
				<div data-audit-toast>
					<FloatingToastChip
						variant="info"
						anchor="viewport-bottom-right"
						label={toast}
						ttlMs={6_000}
						onDismiss={() => setToast(null)}
					/>
				</div>
			)}
		</div>
	);
}

/** Browser download of an export. */
function download(jsonl: string, name: string) {
	const url = URL.createObjectURL(new Blob([jsonl], { type: 'application/x-ndjson' }));
	const a = document.createElement('a');
	a.href = url;
	a.download = name;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function ReadFailed({
	log,
}: {
	log: Pick<Loaded<unknown>, 'error' | 'loading' | 'at' | 'reload'>;
}) {
	if (!log.error) return null;
	return (
		<Note
			tone="failed"
			data-load-failed=""
			title="Couldn’t load the audit log"
			action={
				<PanelButton kind="outline" disabled={log.loading} onClick={() => void log.reload()}>
					Try again
				</PanelButton>
			}
		>
			{whyFailed(log.error)}
			{log.at !== null && ` These entries are from ${clock(log.at)}. Newer ones may be missing.`}
		</Note>
	);
}

function PickOne({
	label,
	all,
	value,
	options,
	onPick,
}: {
	label: string;
	all: string;
	value: string;
	options: readonly Option[];
	onPick: (id: string) => void;
}) {
	return (
		<select
			aria-label={label}
			value={value}
			onChange={(e) => onPick(e.target.value)}
			className={cn(SELECT, 'max-w-52')}
		>
			<option value="all">{all}</option>
			{options.map((o) => (
				<option key={o.id} value={o.id}>
					{o.label}
				</option>
			))}
		</select>
	);
}

function Filters({
	rows,
	filter,
	onFilter,
	project,
	projectName,
	onProject,
	t1,
}: {
	rows: readonly AuditRow[];
	filter: LogFilter;
	onFilter: (f: LogFilter) => void;
	project: boolean;
	projectName: string;
	onProject: (one: boolean) => void;
	t1: boolean;
}) {
	const people = useMemo(() => peopleIn(rows), [rows]);
	const devices = useMemo(() => devicesIn(rows), [rows]);
	const q = filter.q.trim();
	// Where someone would look for it, and only the desktop app records it.
	const aboutLock = isBrowserHost() && (filter.kind === 'access' || /\block/i.test(q));
	const notes: ReactNode[] = [];
	if (t1 && !project) {
		notes.push('You see what you did, what was about you, and what happened in projects you own.');
	}
	if (project) {
		notes.push(
			`Only entries that say they belong to ${projectName}. Sign-ins, pairings, and typing and messages in your own workspace don’t say which project, so they aren’t here.`
		);
	}
	if (q) {
		notes.push(
			`“Export all that match” looks for “${q}” in the raw record, not in these sentences, so it can find other entries than this page.`
		);
	}
	if (aboutLock) {
		notes.push('Not recorded: locking and unlocking Ikenga in a browser.');
	}
	return (
		<div className="flex flex-col gap-2">
			<div className="flex flex-wrap items-center gap-2">
				<div className="relative min-w-0 flex-1 basis-56 sm:max-w-72">
					<Search
						aria-hidden
						className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-muted-foreground"
					/>
					<input
						type="search"
						aria-label="Search the log"
						placeholder="Search the log"
						value={filter.q}
						onChange={(e) => onFilter({ ...filter, q: e.target.value })}
						className={cn(FIELD, 'pl-8')}
					/>
				</div>
				<PickOne
					label="Person"
					all="Everyone"
					value={filter.who}
					options={people}
					onPick={(id) => onFilter({ ...filter, who: id })}
				/>
				<PickOne
					label="Device"
					all="Any device"
					value={filter.device}
					options={devices}
					onPick={(id) => onFilter({ ...filter, device: id })}
				/>
				<PickOne
					label="What happened"
					all="Everything"
					value={filter.kind}
					options={LOG_KINDS}
					onPick={(id) => onFilter({ ...filter, kind: id as LogFilter['kind'] })}
				/>
				<div className="sm:ml-auto">
					<Choice
						label="Project"
						value={project ? 'one' : 'all'}
						options={[
							{ value: 'all', label: 'All projects' },
							{ value: 'one', label: projectName },
						]}
						onChange={(v) => onProject(v === 'one')}
					/>
				</div>
			</div>
			{notes.map((n, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: fixed sentences in a fixed order
				<p key={i} className="m-0 max-w-[80ch] text-xs leading-relaxed text-muted-foreground">
					{n}
				</p>
			))}
		</div>
	);
}

function Entries({
	rows,
	loadedRows,
	more,
	project,
	onClear,
}: {
	rows: readonly AuditRow[];
	loadedRows: number;
	more: boolean;
	project: string | null;
	onClear: (() => void) | null;
}) {
	if (loadedRows === 0) {
		return (
			<EmptyCard title={project ? `Nothing recorded for ${project}` : 'Nothing recorded yet'}>
				Answers to agents’ requests, paired devices, sign-ins and changes to who has access show
				here.
			</EmptyCard>
		);
	}
	if (rows.length === 0) {
		return (
			<EmptyCard
				title="Nothing matches"
				action={
					onClear && (
						<PanelButton kind="outline" onClick={onClear}>
							Clear the filters
						</PanelButton>
					)
				}
			>
				{more
					? `None of the ${loadedRows.toLocaleString()} loaded entries match. Older ones may.`
					: 'None of the entries match.'}
			</EmptyCard>
		);
	}
	const days = byDay(rows, Date.now());
	return (
		<>
			{days.map((d, i) => (
				<SettingsCard
					key={d.rows[0].seq}
					flush
					title={d.title}
					// The oldest day may go on in what isn't loaded.
					aside={`${entries(d.rows.length)}${more && i === days.length - 1 ? ' loaded' : ''}`}
				>
					<Table label={d.title} columns={['What happened', 'Who', 'From', 'Time']} buttons={false}>
						{d.rows.map((r) => (
							<Entry key={r.seq} row={r} />
						))}
					</Table>
				</SettingsCard>
			))}
		</>
	);
}

function Entry({ row }: { row: AuditRow }) {
	const said = inWords(row);
	const by = who(row);
	const place = from(row);
	const at = new Date(row.atMs);
	return (
		<tr className={ROW} data-seq={row.seq} data-kind={row.kind}>
			<td className={cn(CELL, 'min-w-64 [overflow-wrap:anywhere]')}>
				<span className="block font-medium">{said.what}</span>
				{said.about && (
					<span className="block font-mono text-xs text-muted-foreground">{said.about}</span>
				)}
			</td>
			<td className={cn(by.known ? CELL : CELL_QUIET, 'w-40 min-w-28')}>{by.name}</td>
			<td className={cn(CELL_QUIET, 'w-44 min-w-32')}>
				{place.name && <span className="block">{place.name}</span>}
				{place.address && (
					<span className="block font-mono text-xs [overflow-wrap:anywhere]">{place.address}</span>
				)}
				{/* Something Ikenga did, or nobody did, came from no device. */}
				{!place.name &&
					!place.address &&
					by.name !== 'Ikenga' &&
					by.name !== 'Nobody' &&
					'Not known'}
			</td>
			<td className={cn(CELL_QUIET, 'w-20 whitespace-nowrap')}>
				<time dateTime={at.toISOString()} title={at.toLocaleString()}>
					{clock(row.atMs)}
				</time>
			</td>
		</tr>
	);
}

/** The log no longer adds up. Ikenga refuses new access until someone looks. */
function Damaged({
	seq,
	status,
	onRepaired,
	onDone,
}: {
	seq: number;
	status: AccessStatus | null;
	onRepaired: () => Promise<void>;
	onDone: (words: string) => void;
}) {
	const [asking, setAsking] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const here = canReseal(status);
	const repair = async () => {
		setBusy(true);
		setError(null);
		try {
			await accessAuditReseal(seq);
			setAsking(false);
			onDone('The log is repaired. Access can be changed again.');
			await onRepaired();
		} catch (e) {
			setError(notDone('The log is still damaged.', parseAccessError(e)));
		} finally {
			setBusy(false);
		}
	};
	return (
		<>
			<Note
				tone="failed"
				data-audit-banner="degraded"
				title={`This log is damaged at entry ${seq}`}
				action={
					here && (
						<PanelButton
							{...personOnly}
							kind="outline"
							onClick={() => {
								setError(null);
								setAsking(true);
							}}
						>
							Repair the log…
						</PanelButton>
					)
				}
			>
				Something changed it outside Ikenga, or its file was damaged. Until it’s repaired, nobody
				can pair, invite or remove anyone or anything, or change what they may do. Links to files
				can still be turned off.
				{!here &&
					(status?.tier === 't1' ? (
						<>
							{' '}
							To repair it, someone runs this on the server as root:{' '}
							<code className="font-mono text-xs text-foreground">
								ikenga-server audit reseal --ack {seq}
							</code>
						</>
					) : (
						' Repair it on the computer Ikenga runs on.'
					))}
			</Note>
			<ConfirmDialog
				open={asking}
				state="audit-repair"
				title="Repair the log?"
				keep="Not now"
				act="Repair the log"
				acting="Repairing…"
				busy={busy}
				error={error}
				byPerson
				onClose={() => setAsking(false)}
				onConfirm={() => void repair()}
			>
				<p className="m-0">
					This doesn’t bring back what was at entry {seq}. The damage stays marked in the log for
					good, and changes to access work again.
				</p>
				<p className="m-0 text-muted-foreground">
					If you don’t know how it happened, find out first who can reach Ikenga’s files on this
					computer.
				</p>
			</ConfirmDialog>
		</>
	);
}

/** What someone could look for here and not find. */
function Gaps() {
	const id = useId();
	return (
		<section
			data-setting="audit-gaps"
			aria-labelledby={id}
			className="border-t border-border-soft pt-4 text-[13px] leading-relaxed text-muted-foreground"
		>
			<h2 id={id} className="m-0 text-sm font-semibold text-foreground">
				What isn’t recorded
			</h2>
			<ul className="m-0 flex max-w-[80ch] list-disc flex-col gap-1 pt-1.5 pl-5">
				<li>
					App lock in a browser. Only the desktop app records when Ikenga is locked and unlocked.
				</li>
				<li>
					What someone told an agent. An entry says that they typed, sent a message or started
					something, never the words, and at most once every 10 minutes for each terminal or run.
				</li>
				<li>
					Typing and messages in the desktop app, or in a browser that uses the server’s own token.
				</li>
				<li>
					Older messages sent without opening the terminal, such as those from the phone’s remote
					page. They are recorded from this version on.
				</li>
				<li>What agents do by themselves, and what they are allowed to do without asking.</li>
				<li>
					Which agent asked for a saved key. An entry says that a program on this computer did, at
					most once every 10 minutes for each key.
				</li>
				<li>
					Saved keys used, saved or removed in a browser or on a server, and keys that programs read
					by themselves. Only the desktop app records keys.
				</li>
				<li>
					Your own changes to files, commits and packages, most settings, and closing terminals.
				</li>
			</ul>
			<p className="m-0 max-w-[80ch] pt-2">
				If an entry can’t be written, most things still go ahead. So a missing entry doesn’t prove
				that something didn’t happen. Someone who controls the computer Ikenga runs on could also
				change the file itself. Ikenga checks for that when it starts.
			</p>
		</section>
	);
}
