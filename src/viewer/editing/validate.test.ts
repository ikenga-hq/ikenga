import { describe, expect, it } from 'vitest';
import {
	asSentence,
	validateJson,
	validateJsonLines,
	validateToml,
	validateYaml,
	validationKindFor,
	validatorFor,
} from './validate';

describe('validationKindFor / validatorFor', () => {
	it('maps extensions to checks', () => {
		expect(validationKindFor('/a/b.json')).toBe('json');
		expect(validationKindFor('/a/b.JSONL')).toBe('jsonl');
		expect(validationKindFor('/a/b.yml')).toBe('yaml');
		expect(validationKindFor('/a/b.yaml')).toBe('yaml');
		expect(validationKindFor('/a/b.toml')).toBe('toml');
		for (const p of ['/a/tsconfig.build.json', 'C:\\a\\.vscode\\settings.json', '/a/x.jsonc']) {
			expect(validationKindFor(p)).toBe('settings');
		}
		expect(validationKindFor('/a/tsconfig/b.json')).toBe('json');
		expect(validationKindFor('/a/b.json5')).toBe('unvalidated');
		expect(validationKindFor('/a/b.csv')).toBe('none');
		expect(validationKindFor('/a/b.ts')).toBe('none');
	});

	it('gives no validator for CSV, JSON5 or plain code', () => {
		expect(validatorFor('/a.csv')).toBeNull();
		expect(validatorFor('/a.json5')).toBeNull();
		expect(validatorFor('/a.py')).toBeNull();
		expect(validatorFor('/a.json')).not.toBeNull();
	});
});

describe('JSON', () => {
	it('accepts valid JSON', () => {
		expect(validateJson('{"a": [1, 2]}')).toEqual({ ok: true });
	});

	it('says which line is wrong and what it needs', () => {
		const r = validateJson('{"a": 1\n "b": 2}');
		expect(r).toEqual({ ok: false, format: 'JSON', message: 'line 1 needs a comma at its end', line: 1, col: 8 });
		expect(!r.ok && asSentence(r.message)).toBe('Line 1 needs a comma at its end.');
	});

	it('settings can be saved with their comments, and not when they are broken', async () => {
		const check = validatorFor('/a/tsconfig.json');
		expect(await check?.('{\n// strict\n"a": true,\n}')).toEqual({ ok: true });
		expect(await check?.('{\n// strict\n"a": tru\n}')).toMatchObject({ ok: false, line: 3 });
		expect(await validatorFor('/a/b.json')?.('{\n// strict\n"a": true}')).toMatchObject({ line: 2 });
	});
});

describe('JSON Lines', () => {
	it('accepts one document per line, blank lines allowed', () => {
		expect(validateJsonLines('{"a":1}\n\n[2]\n')).toEqual({ ok: true });
	});

	it('reports the failing line number', () => {
		const r = validateJsonLines('{"a":1}\n{"b":\n{"c":3}');
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.line).toBe(2);
		expect(r.message).toMatch(/line 2/);
	});
});

describe('YAML', () => {
	it('accepts a multi-document stream', async () => {
		expect(await validateYaml('a: 1\n---\nb: [1, 2]\n')).toEqual({ ok: true });
	});

	it('accepts an empty file', async () => {
		expect(await validateYaml('')).toEqual({ ok: true });
	});

	it('rejects invalid YAML with line/col', async () => {
		const r = await validateYaml('a: 1\n---\nb: [1, 2\nc: 3\n');
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.message).toBe(`line ${r.line} isn’t right`);
		expect(r.detail).toBeTruthy();
		expect(r.detail).not.toContain('\n');
		expect(r.line).toBeGreaterThanOrEqual(3);
		expect(r.col).toBeGreaterThanOrEqual(1);
	});
});

describe('TOML', () => {
	it('accepts valid TOML', async () => {
		expect(await validateToml('title = "x"\n[owner]\nname = "y"\n')).toEqual({ ok: true });
	});

	it('rejects invalid TOML with line/col', async () => {
		const r = await validateToml('a = 1\nb = [1,\nc');
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.message).toBe('line 3 isn’t right');
		expect(r.detail).toBeTruthy();
		expect(r.line).toBe(3);
		expect(r.col).toBe(1);
	});
});
