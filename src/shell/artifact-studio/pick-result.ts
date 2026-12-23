/** A part of the page someone picked, as the page's script describes it. */
export interface PickResult {
	/** CSS selector that round-trips to the picked element via querySelector. */
	selector: string;
	/** Position fraction inside the iframe viewport (0..1). 0,0 = top-left. */
	positionX: number;
	positionY: number;
	/** Element screenshot, base64-encoded PNG. */
	screenshotBase64: string;
	screenshotWidth: number;
	screenshotHeight: number;
	/** A 1-2 word description for the picker's "you clicked: foo" preview.
	 *  Best-effort — uses tagName + truncated text content. */
	elementLabel: string;
}
