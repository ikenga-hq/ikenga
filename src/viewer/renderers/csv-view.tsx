// A delimited file (`.csv`, `.tsv`) as a table; Edit shows it as the text it is.

import { useMemo } from 'react';
import { EditableTextFrame } from '../editing/editable-text-frame';
import { WithText } from '../lib/with-text';
import { TableView } from '../table/table-view';

interface CsvViewProps {
	path: string;
	/** Show the Edit toggle (plans/file-editing F1: CSV edits as text in v1, no
	 *  validation). Defaults false so thumbnails and embeds stay read-only. */
	editable?: boolean;
	/** The pane this view lives in — scopes its editing session. */
	paneId?: string;
	line?: number;
	col?: number;
}

export function CsvView({ path, editable = false, paneId, line, col }: CsvViewProps) {
	if (!editable) {
		return <WithText path={path}>{(text) => <Csv path={path} text={text} line={line} />}</WithText>;
	}
	return (
		<EditableTextFrame
			path={path}
			paneId={paneId}
			line={line}
			col={col}
			renderView={(text) => <Csv path={path} text={text} line={line} />}
		/>
	);
}

function Csv({ path, text, line }: { path: string; text: string; line?: number }) {
	const tabs = path.toLowerCase().endsWith('.tsv');
	const source = useMemo(() => ({ text, tabs }), [text, tabs]);
	// Another line asked for in the same file is another look at it.
	return <TableView key={`${path}:${line ?? ''}`} path={path} source={source} line={line} />;
}
