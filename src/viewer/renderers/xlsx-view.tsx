// A workbook as tables, one sheet at a time, read-only.

import { useMemo } from 'react';
import { type LoadedFile, WithFile } from '../lib/with-file';
import { TableView } from '../table/table-view';

export function XlsxView({ path }: { path: string }) {
	return <WithFile path={path}>{(file) => <Workbook file={file} />}</WithFile>;
}

function Workbook({ file }: { file: LoadedFile }) {
	const source = useMemo(() => ({ bytes: file.bytes }), [file]);
	return <TableView path={file.path} source={source} />;
}
