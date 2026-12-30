// What a Markdown file's own HTML may do in our window: format text, and nothing else.

import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/home', () => ({
	loadHome: async () => '/home/a',
	getHomeSync: () => '/home/a',
	shortPath: (p: string) => p,
}));

import { Markdown } from './markdown';

afterEach(cleanup);
const draw = (content: string) => render(<Markdown content={content} allowHtml />).container;

it.each([
	['a frame with its own page', '<iframe srcdoc="<script>top.x=1</script>"></iframe>'],
	['a frame from elsewhere', '<iframe src="https://e.example/"></iframe>'],
	['a script', '<script>top.x=1</script>'],
	['an object', '<object data="https://e.example/"></object>'],
	['an embed', '<embed src="https://e.example/">'],
	['a style sheet', '<link rel="stylesheet" href="https://e.example/">'],
	['styles', '<style>body{background:url(https://e.example/)}</style>'],
	['a form', '<form action="https://e.example/"><button>x</button></form>'],
	['a drawing', '<svg onload="top.x=1"><image href="https://e.example/"/></svg>'],
	['a film', '<video src="https://e.example/" poster="https://e.example/"></video>'],
	['another base for links', '<base href="https://e.example/">'],
	['a page that goes elsewhere', '<meta http-equiv="refresh" content="0;url=https://e.example/">'],
	['a template', '<template><img src="https://e.example/"></template>'],
])('%s is not there', (_, html) => {
	const box = draw(`before\n\n${html}\n\nafter`);
	expect(box.innerHTML).not.toContain('e.example');
	expect(box.innerHTML).not.toContain('top.x');
	expect(
		box.querySelector('iframe,script,object,embed,link,style,form,svg,video,base,meta,template')
	).toBeNull();
	expect(box.textContent).toMatch(/before\s+(x\s+)?after/);
});

it('nothing hangs on what is there: no handler, style, class or address that runs', () => {
	const box = draw(`<p style="position:fixed" class="fixed inset-0" onclick="top.x=1">p</p>
<img src="x.png" onerror="top.x=1"><a href="javascript:top.x=1">a</a>
<details open ontoggle="top.x=1"><summary>s</summary>d</details><b id="root">b</b>`);
	expect(box.innerHTML).not.toMatch(/top\.x|javascript|position:|inset-0| on[a-z]+=/);
	expect(box.querySelector('#root')).toBeNull();
	expect(box.querySelector('details')?.hasAttribute('open')).toBe(true);
});

it('HTML that formats stays, and so does Markdown’s own', () => {
	const box = draw(`<h2 align="center">T</h2>

<kbd>K</kbd> <mark>M</mark> H<sub>2</sub>O <img src="a.png" width="40" alt="A">

<table><tr><td colspan="2">c</td></tr></table>

- [x] done

\`\`\`ts
const a = 1;
\`\`\`

Text[^1].

[^1]: Note.
`);
	for (const s of ['kbd', 'mark', 'sub', 'img[width="40"]', 'td[colspan="2"]', 'input[checked]']) {
		expect(box.querySelector(s), s).not.toBeNull();
	}
	expect(box.querySelector('h2')?.getAttribute('align')).toBe('center');
	expect(box.textContent).toContain('const a = 1;');
	// A footnote's link finds its note.
	const to = box.querySelector('a[href*="fn-1"]')?.getAttribute('href')?.slice(1);
	expect(to).toBeTruthy();
	expect(box.querySelector(`[id="${to}"]`)?.textContent).toContain('Note.');
	// A heading is still found by its own name.
	expect(draw('## Go to me').querySelector('h2')?.id).toBe('go-to-me');
});

it('a picture from the internet is only named, unless whoever draws it says otherwise', () => {
	const text = '![a](https://e.example/?secret) ![b][r] ![c](here.png)\n\n[r]: //e.example/b';
	for (const allowHtml of [false, true]) {
		const { container, unmount } = render(<Markdown content={text} allowHtml={allowHtml} />);
		expect([...container.querySelectorAll('img')].map((i) => i.alt)).toEqual(['c']);
		expect(container.innerHTML).not.toContain('secret');
		expect(container.querySelectorAll('[data-picture-from="e.example"]')).toHaveLength(2);
		unmount();
	}
});
