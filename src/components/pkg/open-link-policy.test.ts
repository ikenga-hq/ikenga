import { describe, expect, it } from 'vitest';
import { classifyPkgLink } from './open-link-policy';

describe('classifyPkgLink', () => {
	it('opens ordinary web and mail addresses', () => {
		expect(classifyPkgLink('https://github.com/o/r/pull/1')).toEqual({
			action: 'open',
			url: 'https://github.com/o/r/pull/1',
		});
		expect(classifyPkgLink('http://example.com/x').action).toBe('open');
		expect(classifyPkgLink('mailto:me@x.example?subject=hi').action).toBe('open');
	});

	it('refuses anything that is not an http(s)/mailto address', () => {
		for (const u of [
			'',
			'   ',
			'not a url',
			'javascript:alert(1)',
			'file:///etc/passwd',
			'data:text/html,x',
			'ftp://h/x',
			'tauri://localhost',
		]) {
			expect(classifyPkgLink(u).action).toBe('refuse');
		}
		expect(classifyPkgLink(123 as unknown).action).toBe('refuse');
		expect(classifyPkgLink(null as unknown).action).toBe('refuse');
	});

	it('refuses a user:pass@host address that hides where it goes', () => {
		expect(classifyPkgLink('https://bank.example@elsewhere.example/pay').action).toBe('refuse');
	});
});
