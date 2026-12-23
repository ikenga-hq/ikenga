import { expect, it } from 'vitest';
import { continueEdit, placeTextEdit } from './place-text-edit';

const page = (body: string) =>
	`<!doctype html>\n<html>\n<head><title>T</title></head>\n\n<body class='x'>\n${body}\n\n</body>\n</html>\n<!-- end -->\n`;
/** The edit, when only `to` in place of `cut` is different in the file. */
function exact(body: string, selector: string, from: string, html: string, after: string) {
	const r = placeTextEdit(page(body), selector, from, html);
	expect('source' in r && r.source).toBe(page(after));
}

it('changes the edited text and nothing else', () => {
	exact(
		"<h1  class='a'>Old</h1>\n  <p>One<br/>two</p>",
		'h1',
		'Old',
		'New',
		"<h1  class='a'>New</h1>\n  <p>One<br/>two</p>"
	);
});

it('never takes another place with the same text', () => {
	const cells = (b: string) =>
		`<!-- <td>9</td> --><script>const s = '<td>9</td>';</script>\n<table><tr><td title="<td>9">9</td><td>${b}</td><td>9</td></tr></table>`;
	exact(cells('9'), 'td:nth-of-type(2)', '9', '14', cells('14'));
	exact('9 <b>9</b> <i>9</i>', 'i', '9', '3', '9 <b>9</b> <i>3</i>');
});

it('elements inside the same kind of element', () => {
	exact(
		'<div>a<div id=in>b<div>c</div></div>a</div>',
		'#in',
		'b<div>c</div>',
		'z',
		'<div>a<div id=in>z</div>a</div>'
	);
});

it('entities: found however the file writes them, and written so that they mean the same', () => {
	// The page says `&amp;` and `&nbsp;` for each of these.
	for (const written of ['Q&A&nbsp;now', 'Q&amp;A\u00a0now', 'Q&#38;A&#160;now']) {
		exact(
			`<p>${written}</p><p>Q&amp;A&nbsp;now</p>`,
			'p',
			'Q&amp;A&nbsp;now',
			'R&amp;B&nbsp;&lt;now&gt;',
			'<p>R&amp;B&nbsp;&lt;now&gt;</p><p>Q&amp;A&nbsp;now</p>'
		);
	}
	// Text that spells an entity stays that text.
	exact('<p>x</p>', 'p', 'x', '&amp;amp; and &amp;nbsp;', '<p>&amp;amp; and &amp;nbsp;</p>');
});

it('a page whose tags don’t nest is written whole, with its content', () => {
	const r = placeTextEdit(page('<ul><li>One<li>Two</ul>'), 'li', 'One', 'First');
	expect('at' in r && r.at).toBeNull();
	const read = new DOMParser().parseFromString('source' in r ? r.source : '', 'text/html');
	expect([...read.querySelectorAll('li')].map((l) => l.textContent)).toEqual(['First', 'Two']);
	expect(read.title).toBe('T');
});

it('says when there is no place for it', () => {
	expect(placeTextEdit(page('<p>a</p>'), '#gone', 'a', 'b')).toEqual({ why: 'missing' });
	expect(placeTextEdit(page('<p>a</p>'), 'p', 'drawn', 'b')).toEqual({ why: 'different' });
});

it('typing on goes to the same place, and is checked again once it has tags', () => {
	const before = page('<h1>Old</h1><p>Old</p>');
	const first = placeTextEdit(before, 'p', 'Old', 'N');
	const at = 'at' in first ? first.at : null;
	expect(continueEdit(before, at, 'New &amp;')).toBe(page('<h1>Old</h1><p>New &amp;</p>'));
	expect(continueEdit(before, at, 'New<br>')).toBeNull();
	expect(continueEdit(before, null, 'New')).toBeNull();
});
