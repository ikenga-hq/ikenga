import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const open = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock('@/lib/transport/shims', async (orig) => ({
	...(await orig<typeof import('@/lib/transport/shims')>()),
	openExternalUrl: open,
}));
import { installStay } from './stay';

let off = () => {};
beforeEach(() => {
	open.mockClear();
	off = installStay();
});
afterEach(() => {
	off();
	document.body.innerHTML = '';
});

/** Clicks the link in `html`; whether the browser was kept from following it. */
function click(html: string, type = 'click', button = 0): boolean {
	document.body.innerHTML = html;
	const at = document.querySelector('b, text, area') ?? document.body.firstElementChild;
	const e = new MouseEvent(type, { bubbles: true, cancelable: true, button });
	// jsdom can't go anywhere; what matters is whether it would have.
	at?.dispatchEvent(e);
	return e.defaultPrevented;
}
const here = location.origin;

it.each([
	['a web address', '<a href="https://e.example/a"><b>x</b></a>', 'https://e.example/a'],
	['a mail address', '<a href="mailto:a@e.example">x</a>', 'mailto:a@e.example'],
	['another port', '<a href="http://localhost:9/">x</a>', 'http://localhost:9/'],
	['a part of a picture', '<map><area href="https://e.example/m"></map>', 'https://e.example/m'],
	['a drawing', '<svg><a xlink:href="https://e.example/s"><text>x</text></a></svg>', 'https://e.example/s'],
	['one meant for this window', '<a target="_self" href="//e.example/t">x</a>', 'http://e.example/t'],
])('%s opens in the browser', (_, html, url) => {
	expect(click(html)).toBe(true);
	expect(open.mock.calls).toEqual([[url]]);
	open.mockClear();
	expect(click(html, 'auxclick', 1)).toBe(true);
	expect(open).toHaveBeenCalledTimes(1);
});

it.each([
	['a script', '<a href="javascript:void 0">x</a>'],
	['a file on this computer', '<a href="file:///etc/passwd">x</a>'],
	['a file that is looked at', `<a href="${here}/__viewer/t/a.html">x</a>`],
	['no address at all', '<a href="http://">x</a>'],
])('%s goes nowhere', (_, html) => {
	expect(click(html)).toBe(true);
	expect(open).not.toHaveBeenCalled();
});

it.each([
	['a page of ours', '<a href="/settings">x</a>'],
	['a place on this one', '<a href="#x">x</a>'],
	['a new window', '<a target="_blank" href="https://e.example/">x</a>'],
	['something to save', '<a download="a" href="blob:x">x</a>'],
	['no link', '<a>x</a>'],
	['no link either', '<p>x</p>'],
])('%s is left alone', (_, html) => {
	expect(click(html)).toBe(false);
	expect(open).not.toHaveBeenCalled();
});

it('leaves a click alone that has been dealt with', () => {
	document.body.innerHTML = '<a href="https://e.example/">x</a>';
	const a = document.querySelector('a') as HTMLAnchorElement;
	a.addEventListener('click', (e) => e.preventDefault());
	a.click();
	expect(open).not.toHaveBeenCalled();
});

it('a form is sent nowhere else', () => {
	const send = (html: string) => {
		document.body.innerHTML = html;
		const form = document.querySelector('form') as HTMLFormElement;
		const submitter = form.querySelector('button');
		const e = new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter });
		form.dispatchEvent(e);
		return e.defaultPrevented;
	};
	expect(send('<form action="https://e.example/"></form>')).toBe(true);
	expect(send('<form><button formaction="https://e.example/"></button></form>')).toBe(true);
	expect(send('<form action="/login"></form>')).toBe(false);
	expect(send('<form></form>')).toBe(false);
});
