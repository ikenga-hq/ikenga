import { EditableTextFrame } from '../editing/editable-text-frame';
import { WithText } from '../lib/with-text';
import { CodeBody } from './code-body';

interface CodeViewProps {
	path: string;
	line?: number;
	col?: number;
	/** Show the Edit toggle (plans/file-editing). Defaults false so thumbnails,
	 *  history and grid embeds stay read-only. */
	editable?: boolean;
	/** The pane this view lives in — scopes its editing session. */
	paneId?: string;
}

export function CodeView({ path, line, col, editable = false, paneId }: CodeViewProps) {
	if (editable) {
		return (
			<EditableTextFrame
				path={path}
				paneId={paneId}
				line={line}
				col={col}
				renderView={(text) => <CodeBody path={path} text={text} line={line} col={col} />}
			/>
		);
	}
	return <CodeReadOnly path={path} line={line} col={col} />;
}

/** Read-only loader — the thumbnail / history / grid path. */
function CodeReadOnly({ path, line, col }: { path: string; line?: number; col?: number }) {
	return (
		<WithText path={path}>
			{(text) => <CodeBody path={path} text={text} line={line} col={col} />}
		</WithText>
	);
}
