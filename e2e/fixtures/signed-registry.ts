// A Store with things in it, for the browser specs.
//
// The app only believes a registry list signed with its built-in key, and that
// check stays on here: the served bundle gets a throwaway public key in place
// of the real one, and the lists are signed with its other half. Nothing in
// the product knows about this.

import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { Page } from '@playwright/test';
import { REGISTRY_PUBKEY } from '../../src/lib/registry/client';

export interface FakePkg {
	name: string;
	version: string;
	kind: string;
	description: string;
	manifest: Record<string, unknown>;
	size?: number;
}

const HOST = 'https://registry.ikenga.dev';
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
/** `@ikenga/pkg-mail` → `mail`, the detail file's name. */
const shortName = (n: string) => n.replace(/^@[^/]+\/(?:pkg-)?/, '');

export async function installSignedRegistry(
	page: Page,
	pkgs: FakePkg[],
	primitives: unknown[] = [],
	opts: { /** Serve a list that was changed after it was signed. */ tampered?: boolean } = {}
) {
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const keyId = randomBytes(8);
	const alg = Buffer.from('Ed');
	const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
	const pub = Buffer.concat([alg, keyId, raw]).toString('base64');
	const signed = (body: string) =>
		`untrusted comment: e2e\n${Buffer.concat([alg, keyId, sign(null, Buffer.from(body), privateKey)]).toString('base64')}\n`;

	const index = JSON.stringify({
		$schemaVersion: 1,
		updatedAt: '2026-12-01T00:00:00Z',
		pkgs: pkgs.map((p) => ({
			name: p.name,
			latest: p.version,
			kind: p.kind,
			description: p.description,
			detail: `pkgs/${shortName(p.name)}.json`,
		})),
	});
	const catalog = JSON.stringify({
		$schemaVersion: 1,
		updatedAt: '2026-12-01T00:00:00Z',
		primitives,
	});
	const bodies = new Map<string, string>([
		[`${HOST}/index.json`, opts.tampered ? index.replace('2026-12-01', '2026-12-02') : index],
		[`${HOST}/index.json.minisig`, signed(index)],
		[`${HOST}/primitives.json`, catalog],
		[`${HOST}/primitives.json.minisig`, signed(catalog)],
		...pkgs.map(
			(p) =>
				[
					`${HOST}/pkgs/${shortName(p.name)}.json`,
					JSON.stringify({
						$schemaVersion: 1,
						name: p.name,
						updatedAt: '2026-12-01T00:00:00Z',
						versions: [
							{
								version: p.version,
								publishedAt: '2026-12-01T00:00:00Z',
								tarball: `https://registry.npmjs.org/${p.name}/-/x-${p.version}.tgz`,
								integrity: 'sha512-e2e',
								size: p.size ?? 400_000,
								deps: [],
								screenshots: [],
								manifest: p.manifest,
							},
						],
					}),
				] as const
		),
	]);

	await page.route(`${HOST}/**`, (route) => {
		const body = bodies.get(route.request().url().split('?')[0] ?? '');
		return body === undefined
			? route.fulfill({ status: 404, headers: CORS })
			: route.fulfill({ contentType: 'application/json', headers: CORS, body });
	});
	await page.route('**/assets/*.js', async (route) => {
		try {
			const res = await route.fetch();
			const js = await res.text();
			await route.fulfill({ response: res, body: js.replaceAll(REGISTRY_PUBKEY, pub) });
		} catch (e) {
			// A test can be over while a part is still loading. That is no failure of it;
			// anything else is.
			if (!/Test ended|has been closed/.test(String(e))) throw e;
		}
	});
}
