// Bundle entry for the package-frame screenshot responder. `pkg_html.rs` reads
// the bundled output (`src-tauri/resources/pkg-capture-responder.js`) via
// `include_str!` and injects it into every package document, so an opaque-origin
// package pane can render itself for the shell's DOM-to-PNG screenshot path.
//
// Kept separate from the iyke-bridge bundle on purpose — see
// `frame-capture-responder.ts`. Re-bundle with `bun run pkg:capture:bundle`
// after editing the responder.

import { mountFrameCaptureResponder } from './frame-capture-responder';

mountFrameCaptureResponder();
