// A scratchpad as a pane tab. Its scope is stored on the tab, so switching
// project doesn't strand it.

import { ScratchpadEditor } from '@/shell/scratchpads/scratchpad-editor';

export function ScratchpadView({ scope, name }: { scope: string; name: string }) {
	return <ScratchpadEditor key={`${scope}\n${name}`} scope={scope} name={name} />;
}
