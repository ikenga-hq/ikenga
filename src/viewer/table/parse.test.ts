import { expect, it } from 'vitest';
import { parseRows, parseTable } from './parse';

it.each<[string, string, string[][]]>([
	['plain', 'a,b\n1,2\n', [['a', 'b'], ['1', '2']]],
	['Windows line ends, none at the last', 'a,b\r\n1,2', [['a', 'b'], ['1', '2']]],
	['the sign inside quotes', '"Doe, Jane",ok\n', [['Doe, Jane', 'ok']]],
	['a line end inside quotes', '"one\r\ntwo",x\r\n', [['one\r\ntwo', 'x']]],
	['two quotes are one', '"she said ""hi""",\n', [['she said "hi"', '']]],
	['empty cells', ',,\n,b,', [['', '', ''], ['', 'b', '']]],
	['an empty line is a row', 'a\n\nb\n', [['a'], [''], ['b']]],
	['a quote in the middle is a quote', '12" vinyl,x', [['12" vinyl', 'x']]],
	['text after a closed quote is kept', '"a"b,c', [['ab', 'c']]],
	['a quote that never closes loses nothing', '"a,b\nc', [['a,b\nc']]],
	['an empty quoted cell at the end', 'a,""', [['a', '']]],
	['nothing', '', []],
])('%s', (_, text, rows) => {
	expect(parseRows(text, ',')).toEqual(rows);
});

it.each<[string, string, string]>([
	['commas', 'Name,Share\nA,33.34\nB,33.33\n', ','],
	['semicolons, with commas in the numbers', 'Name;Share\nA;33,34\nB;33,33\n', ';'],
	['semicolons without a heading', '33,34;1,5;7,1\n33,33;2,5;8,2\n', ';'],
	['tabs, with commas in the text', 'Name\tCity\nA\tLagos, NG\nB\tAccra, GH\n', '\t'],
	['commas, with one semicolon in each row', 'a;b,c,d,e\na;b,c,d,e\n', ','],
	['a sign only inside quotes', '"a;b","c;d"\n"e","f"\n', ','],
	['one column', 'Name\nA\nB\n', ','],
	['Excel’s own word for it', 'sep=;\r\na,b;c\r\n', ';'],
])('tells %s', (_, text, sign) => {
	expect(parseTable(text, false).separator).toBe(sign);
});

it('rows longer than the heading keep all their cells; empty lines at the end are none', () => {
	expect(parseTable('a,b\n1,2,3,4\n1,2,3,4\n\n\n', false).rows).toEqual([
		['a', 'b'],
		['1', '2', '3', '4'],
		['1', '2', '3', '4'],
	]);
	expect(parseTable('sep=;\na;b\n', false).rows).toEqual([['a', 'b']]);
});
