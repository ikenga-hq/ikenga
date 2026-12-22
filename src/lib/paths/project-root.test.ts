import { describe, expect, it } from 'vitest';
import { isUnderProjectRoot, projectIdForCwd } from './project-root';

describe('isUnderProjectRoot', () => {
	it('matches the root and descendants, not prefix siblings', () => {
		expect(isUnderProjectRoot('/code/app', '/code/app')).toBe(true);
		expect(isUnderProjectRoot('/code/app/sub', '/code/app/')).toBe(true);
		expect(isUnderProjectRoot('/code/app2', '/code/app')).toBe(false);
		expect(isUnderProjectRoot('C:\\code\\app\\x', 'C:/code/app')).toBe(true);
		expect(isUnderProjectRoot(undefined, '/code/app')).toBe(false);
	});
});

describe('projectIdForCwd', () => {
	const projects = [
		{ id: 'app', roots: ['/code/app', '/data/app-extra'] },
		{ id: 'nested', roots: ['/code/app/packages/nested'] },
		{ id: 'rootless', roots: [] },
	];

	it('a nested project keeps its own folders; the outer one gets the rest', () => {
		expect(projectIdForCwd('/code/app/packages/nested/src', projects)).toBe('nested');
		expect(projectIdForCwd('/code/app/packages/other', projects)).toBe('app');
		// Listing order doesn't decide it.
		expect(projectIdForCwd('/code/app/packages/nested', [...projects].reverse())).toBe('nested');
	});

	it('an extra root counts as the project', () => {
		expect(projectIdForCwd('/data/app-extra/x', projects)).toBe('app');
	});

	it('is null when no project contains the folder', () => {
		expect(projectIdForCwd('/tmp', projects)).toBeNull();
		expect(projectIdForCwd('~', projects)).toBeNull();
		expect(projectIdForCwd('', projects)).toBeNull();
	});
});
