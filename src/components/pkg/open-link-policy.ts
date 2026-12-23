// What a package link the host is asked to open may be. Ikenga does not limit
// which sites a package contacts, so a link opens on the first click — there is
// no "declared vs undeclared" split and no confirmation. Two things still hold:
// the address must be an ordinary web (or mail) address, and one that doesn't
// hide where it really goes. The rate limit that stops a page opening links by
// itself lives in the host (`host-mediated`), not here.

/** Open the URL, or refuse it with a reason to show the person. */
export type LinkDecision = { action: 'refuse'; reason: string } | { action: 'open'; url: string };

/** Classify one URL a package asked the host to open. */
export function classifyPkgLink(rawUrl: unknown): LinkDecision {
	if (typeof rawUrl !== 'string' || rawUrl.trim() === '')
		return {
			action: 'refuse',
			reason: 'A package tried to open a link that is not a web address.',
		};

	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return {
			action: 'refuse',
			reason: 'A package tried to open a link that is not a web address.',
		};
	}

	const scheme = url.protocol.replace(/:$/, '').toLowerCase();
	// mailto opens the person's own mail client; it's not a web address but is allowed.
	if (scheme === 'mailto') return { action: 'open', url: url.href };
	if (scheme !== 'http' && scheme !== 'https')
		return {
			action: 'refuse',
			reason: 'A package tried to open a link that is not a web address.',
		};

	// `https://bank.com@elsewhere.example/` reads as "bank.com" but goes to
	// "elsewhere.example" — refuse a user:pass@host address outright.
	if (url.username !== '' || url.password !== '')
		return {
			action: 'refuse',
			reason: 'A package tried to open a link that hides where it really goes.',
		};

	return { action: 'open', url: url.href };
}
