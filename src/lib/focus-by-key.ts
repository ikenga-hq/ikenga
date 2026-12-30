/**
 * Move the focus for someone using the keyboard. `:focus-visible` isn't enough:
 * WebKit (Linux and Mac) goes by how the element before got its focus, so after a
 * click into a field the arrow keys would move an invisible focus. What is focused
 * here has `data-by-key` until it loses the focus; style both.
 */
export function focusByKey(el: HTMLElement | null | undefined): void {
	if (!el) return;
	el.dataset.byKey = '';
	el.addEventListener('blur', () => delete el.dataset.byKey, { once: true });
	el.focus();
}
