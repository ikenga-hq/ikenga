// Structured-format validation before save (plans/file-editing F1, Shape 3).
//
// JSON and JSON Lines use the built-in JSON.parse. YAML (`yaml`) and TOML
// (`smol-toml`) parsers are loaded lazily, the first time such a file is saved,
// so they stay out of the main bundle. CSV is saved as text with no check (F1),
// and JSON5 has no parser here, so it is saved unvalidated and the toolbar says
// so.
//
// Whether JSON is right is the browser's word; what is wrong and where is ours
// (`json-problem.ts`): the browsers' messages differ, and WebKit's have no line.

import { type JsonRules, jsonProblem } from '../lib/json-problem';

export type ValidationResult =
	| { ok: true }
	| {
			ok: false;
			/** Goes on after "Not saved: ". */
			message: string;
			/** What the file has to be. */
			format: 'JSON' | 'YAML' | 'TOML';
			/** The parser's own words, where ours don't say it all. */
			detail?: string;
			line?: number;
			col?: number;
	  };

export type Validator = (text: string) => Promise<ValidationResult>;

export type ValidationKind = 'json' | 'settings' | 'jsonl' | 'yaml' | 'toml' | 'unvalidated' | 'none';

const OK: ValidationResult = { ok: true };

/** Settings whose own programs take comments and a last comma. */
const SETTINGS =
	/(?:^|[\\/])(?:[tj]sconfig[^\\/]*|devcontainer|\.eslintrc|\.vscode[\\/][^\\/]+)\.json$|\.(?:jsonc|code-workspace)$/;

/** Which check a path gets on save. `unvalidated` = a structured format we
 *  cannot parse here (JSON5); `none` = plain text. */
export function validationKindFor(path: string): ValidationKind {
	const lower = path.toLowerCase();
	if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return 'jsonl';
	if (lower.endsWith('.json5')) return 'unvalidated';
	if (SETTINGS.test(lower)) return 'settings';
	if (lower.endsWith('.json')) return 'json';
	if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
	if (lower.endsWith('.toml')) return 'toml';
	return 'none';
}

/** The validator for `path`, or null when its content is not checked. */
export function validatorFor(path: string): Validator | null {
	switch (validationKindFor(path)) {
		case 'json':
			return async (text) => validateJson(text);
		case 'settings':
			return async (text) => validateJson(text, { relaxed: true });
		case 'jsonl':
			return async (text) => validateJsonLines(text);
		case 'yaml':
			return validateYaml;
		case 'toml':
			return validateToml;
		default:
			return null;
	}
}

export function validateJson(text: string, rules: JsonRules = {}): ValidationResult {
	let detail: string;
	try {
		JSON.parse(text);
		return OK;
	} catch (err) {
		detail = errMessage(err);
	}
	const wrong = jsonProblem(text, rules);
	if (!wrong) {
		return rules.relaxed ? OK : { ok: false, format: 'JSON', message: 'it isn’t JSON', detail };
	}
	return { ok: false, format: 'JSON', message: wrong.says, line: wrong.line, col: wrong.col };
}

export function validateJsonLines(text: string): ValidationResult {
	const lines = text.split('\n');
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trim() === '') continue;
		const r = validateJson(lines[i], { firstLine: i + 1 });
		if (!r.ok) return r;
	}
	return OK;
}

export async function validateYaml(text: string): Promise<ValidationResult> {
	const { parseAllDocuments } = await import('yaml');
	// All documents, so a multi-document `---` stream is valid. Warnings
	// (unknown tags, …) do not block a save; errors do.
	const docs = parseAllDocuments(text);
	const errors = Array.isArray(docs) ? docs.flatMap((d) => d.errors) : [];
	const streamErrors = (docs as { errors?: unknown[] }).errors ?? [];
	const first = (errors[0] ?? streamErrors[0]) as
		| { message?: string; linePos?: Array<{ line: number; col: number }> }
		| undefined;
	if (!first) return OK;
	const pos = first.linePos?.[0];
	return {
		ok: false,
		format: 'YAML',
		message: pos ? `line ${pos.line} isn’t right` : 'something in it isn’t right',
		detail: firstLine(first.message ?? '').replace(/ at line \d+, column \d+:?$/, ''),
		line: pos?.line,
		col: pos?.col,
	};
}

export async function validateToml(text: string): Promise<ValidationResult> {
	const { parse } = await import('smol-toml');
	try {
		parse(text);
		return OK;
	} catch (err) {
		const e = err as { line?: number; column?: number };
		return {
			ok: false,
			format: 'TOML',
			message: typeof e.line === 'number' ? `line ${e.line} isn’t right` : 'something in it isn’t right',
			detail: firstLine(errMessage(err)).replace(/^Invalid TOML document: /, ''),
			line: typeof e.line === 'number' ? e.line : undefined,
			col: typeof e.column === 'number' ? e.column : undefined,
		};
	}
}

/** As a sentence of its own. */
export const asSentence = (message: string): string =>
	`${message.charAt(0).toUpperCase()}${message.slice(1)}.`;

function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function firstLine(s: string): string {
	const i = s.indexOf('\n');
	return (i === -1 ? s : s.slice(0, i)).trim();
}
