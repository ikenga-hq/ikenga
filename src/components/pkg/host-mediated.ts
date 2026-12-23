// Host-mediated "open link" / "download file" for pkg iframes in a browser
// session.
//
// The pkg iframe is sandboxed `allow-scripts allow-forms` and, per the
// MCP Apps model, deliberately NOT `allow-downloads` / `allow-popups`: a pkg
// that wants to leave the page or hand the user a file asks the HOST
// (`ui/open-link`, `ui/download-file`), which is the one place the shell can
// validate the URL and tell the user when it fails. Without a host handler a
// pkg's "open PR" link or Studio export silently does nothing in a browser
// (the sandbox swallows the popup and the download).
//
// Widening the sandbox flags instead would let a pkg open any URL or write any
// download without passing through that checkpoint, and the popup would be
// unsandboxed (`allow-popups-to-escape-sandbox`) — so the flags stay as they
// are and these handlers carry the weight. Registered for browser sessions
// only: desktop behaviour is unchanged.

import { toast } from '@/lib/toast';
import { isExternalUrl, openExternalUrl, saveBlobAs } from '@/lib/transport/shims';
import { classifyPkgLink } from './open-link-policy';

export interface HostMediatedResult {
	isError?: boolean;
	[key: string]: unknown;
}

/** Who is asking to open a link — for the rate-limit key and the message when
 *  the limit is hit. */
export interface PkgLinkContext {
	pkgId: string;
	pkgName: string;
}

function failed(label: string): HostMediatedResult {
	toast({ label, variant: 'error' });
	return { isError: true };
}

// A package may open a link on the first click (Ikenga doesn't limit which
// sites it reaches), but it may not open one address after another by itself.
// Each open counts against a small per-package, per-minute budget; over it, the
// open is refused with a notice.
const OPENS_PER_MINUTE = 10;
const openTimes = new Map<string, number[]>();

function openWithinBudget(pkgId: string): boolean {
	const now = Date.now();
	const recent = (openTimes.get(pkgId) ?? []).filter((t) => now - t < 60_000);
	if (recent.length >= OPENS_PER_MINUTE) {
		openTimes.set(pkgId, recent);
		return false;
	}
	recent.push(now);
	openTimes.set(pkgId, recent);
	return true;
}

/** Test-only: forget the per-package open budget. */
export function __resetOpenBudget(): void {
	openTimes.clear();
}

export { OPENS_PER_MINUTE };

/**
 * `ui/open-link`, the `window.open` shim, and ordinary links from a package's
 * page. The link opens in the browser on the first click — Ikenga does not
 * limit which sites a package contacts. Only two checks remain: it must be an
 * http(s)/mailto address that doesn't hide where it goes (`classifyPkgLink`),
 * and a package can't open a burst of links by itself (a per-minute limit, with
 * a notice when it's reached).
 */
export async function hostOpenLink(url: string, ctx: PkgLinkContext): Promise<HostMediatedResult> {
	const decision = classifyPkgLink(url);
	if (decision.action === 'refuse') return failed(decision.reason);
	if (!openWithinBudget(ctx.pkgId)) {
		return failed(`${ctx.pkgName} tried to open too many links at once. Wait a moment.`);
	}
	try {
		await openExternalUrl(decision.url);
		return {};
	} catch (e) {
		return failed(`Could not open the link: ${e instanceof Error ? e.message : String(e)}`);
	}
}

interface DownloadPart {
	type?: string;
	uri?: string;
	name?: string;
	mimeType?: string;
	resource?: { uri?: string; mimeType?: string; text?: string; blob?: string };
}

// A safe download name: just the final path segment, with the characters that
// can disguise it removed — control codes, and the bidi overrides/isolates that
// hide the real extension (e.g. "photo\u202Egnp.exe" renders as "photoexe.png").
// The true ending stays visible. Never a path, never hidden/relative.
function cleanDownloadName(uri: string | undefined, fallback: string): string {
	let last = (uri ?? '').split(/[?#]/)[0]?.split(/[/\\]/).filter(Boolean).pop() ?? '';
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control + bidi chars is the point
	last = last.replace(
		/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
		''
	);
	last = last.replace(/^\.+/, '').trim();
	return last || fallback;
}

// A package may not drop a stream of files into Downloads unprompted. Each save
// counts against a small per-package, per-minute budget; over it, the save is
// refused with a message.
const DOWNLOADS_PER_MINUTE = 10;
const downloadTimes = new Map<string, number[]>();

function downloadWithinBudget(pkgId: string): boolean {
	const now = Date.now();
	const recent = (downloadTimes.get(pkgId) ?? []).filter((t) => now - t < 60_000);
	if (recent.length >= DOWNLOADS_PER_MINUTE) {
		downloadTimes.set(pkgId, recent);
		return false;
	}
	recent.push(now);
	downloadTimes.set(pkgId, recent);
	return true;
}

/** Test-only: forget the per-package download budget. */
export function __resetDownloadBudget(): void {
	downloadTimes.clear();
}

export { cleanDownloadName as __cleanDownloadName, DOWNLOADS_PER_MINUTE };

function decodeBase64(b64: string): Uint8Array {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
	return out;
}

/** `ui/download-file`: embedded contents are saved; a linked resource is
 *  opened if it is a web address. Anything else is reported, not dropped. */
export async function hostDownloadFile(
	contents: unknown[],
	ctx: PkgLinkContext
): Promise<HostMediatedResult> {
	let saved = 0;
	for (const raw of contents) {
		const part = (raw ?? {}) as DownloadPart;
		try {
			if (part.type === 'resource' && part.resource) {
				const { resource } = part;
				const type = resource.mimeType || 'application/octet-stream';
				const name = cleanDownloadName(resource.uri, 'download');
				const body: BlobPart | null =
					typeof resource.blob === 'string'
						? (decodeBase64(resource.blob) as BlobPart)
						: typeof resource.text === 'string'
							? resource.text
							: null;
				if (body !== null) {
					if (!downloadWithinBudget(ctx.pkgId)) {
						return failed(`${ctx.pkgName} tried to save too many files at once. Wait a moment.`);
					}
					saveBlobAs(new Blob([body], { type }), name);
					// A download has no prompt, so tell the person it happened.
					toast({ label: `${ctx.pkgName} saved “${name}” to Downloads`, variant: 'notice' });
					saved += 1;
					continue;
				}
			} else if (part.type === 'resource_link' && part.uri && isExternalUrl(part.uri)) {
				// A linked resource is a link to open — put it through the same
				// rule and confirmation as every other package link.
				const r = await hostOpenLink(part.uri, ctx);
				if (r.isError) return r;
				saved += 1;
				continue;
			}
		} catch (e) {
			return failed(`Download failed: ${e instanceof Error ? e.message : String(e)}`);
		}
		return failed('A package tried to download a file the browser cannot save.');
	}
	return saved > 0 ? {} : failed('The package sent nothing to download.');
}
