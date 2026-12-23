// Child half of the screenshot path for a PACKAGE pane.
//
// A package page runs in an iframe sandboxed `allow-scripts` only — opaque
// origin, no `allow-same-origin` — so the shell's DOM-to-PNG capture
// (`screenshot.ts` → `isUnwalkableIframe`) cannot walk into it and drops it
// from the clone, leaving the pane blank. That is exactly the situation
// artifact frames are in, and they solve it by rendering themselves and
// letting the host stand the result in for the frame (`capture-frames.ts`
// `substituteArtifactFrames`). This mounts the same child responder for
// package frames, speaking the identical `bridge-messages` capture protocol.
//
// It ships as its own bundle (`frame-capture.entry.ts` → `bun run
// pkg:capture:bundle`) that `pkg_html.rs::inject_host_bridges` injects into
// package documents only. It is deliberately NOT folded into the iyke-bridge
// bundle: that one is also injected into viewer-served frames, which already
// carry the artifact bridge's identical responder (so folding it in would both
// double-render there and duplicate modern-screenshot's ~26 KB).
//
// Relative imports only: bundled by `bun build … --target browser`, which does
// not apply the `@/` tsconfig path alias — mirrors `artifact/bridge.ts`, the
// sibling child bundle.

import { domToPng } from 'modern-screenshot';
import * as M from '../artifact/bridge-messages';

// Mirror of `artifact/bridge.ts::capturePng` so a package pane renders the same
// way an artifact pane does. `scale: 1` keeps the stand-in <img> a 1:1 match for
// the frame rect; the host scales the whole window capture once.
async function capturePng(el: Element): Promise<{ base64: string; width: number; height: number }> {
	const dataUrl = await domToPng(el as HTMLElement, {
		scale: 1,
		backgroundColor: null,
		timeout: 5000,
	});
	const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
	const img = new Image();
	img.src = dataUrl;
	await img.decode();
	return { base64, width: img.naturalWidth, height: img.naturalHeight };
}

function postToHost(data: M.ChildToHostMessage): void {
	if (window.parent && window.parent !== window) {
		window.parent.postMessage(M.wrapChildMessage(data), '*');
	}
}

/**
 * Listen for the host's `capture` request and answer with a rendering of this
 * document. Registers one `message` listener; it coexists with the iyke bridge
 * and AppBridge listeners because it only acts on the versioned Ikenga host
 * envelope with `kind: 'capture'` and ignores everything else.
 *
 * Idempotent: a second mount is a no-op, since the entry can run more than once
 * if a package page is ever re-bootstrapped in place.
 */
export function mountFrameCaptureResponder(): void {
	const g = globalThis as typeof globalThis & { __ikengaPkgCaptureMounted?: boolean };
	if (g.__ikengaPkgCaptureMounted) return;
	g.__ikengaPkgCaptureMounted = true;

	window.addEventListener('message', (e: MessageEvent) => {
		if (!M.isIkengaHostMessage(e.data)) return;
		// Only the embedding shell may ask the frame to render itself. `e.source`
		// is a WindowProxy that cannot be forged across postMessage; the opaque
		// origin makes `e.origin` useless (always "null"), so this is the check.
		if (!M.isFromExpectedSender(e, window.parent)) return;
		const msg = (e.data as M.HostMessageWrapper).data;
		if (msg.kind !== 'capture') return;

		let el: Element | null = null;
		try {
			el = document.querySelector(msg.selector);
		} catch {
			el = null;
		}
		if (!el) {
			postToHost({
				kind: 'capture-result',
				requestId: msg.requestId,
				base64: '',
				width: 0,
				height: 0,
				error: `selector did not resolve: ${msg.selector}`,
			});
			return;
		}
		void capturePng(el)
			.then((shot) =>
				postToHost({
					kind: 'capture-result',
					requestId: msg.requestId,
					base64: shot.base64,
					width: shot.width,
					height: shot.height,
				})
			)
			.catch((err) =>
				postToHost({
					kind: 'capture-result',
					requestId: msg.requestId,
					base64: '',
					width: 0,
					height: 0,
					// Include the stack: this runs inside an opaque-origin frame where
					// the host cannot otherwise see why a render failed.
					error: err instanceof Error ? (err.stack ?? err.message) : String(err),
				})
			);
	});
}
