// The HTML a Markdown file may bring along. The file is anyone's (a cloned repository,
// an agent, someone the project is shared with) and is drawn in Ikenga's own window, so
// only what formats text gets through: GitHub's list and a few more. Nothing that runs, frames, sends or
// styles: no script, iframe, object, form, `on…`, `style`, or class of ours.

import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';

interface Node {
	properties?: Record<string, unknown>;
	children?: Node[];
}

const schema = {
	...defaultSchema,
	tagNames: [
		...(defaultSchema.tagNames ?? []),
		...[
			'abbr',
			'caption',
			'center',
			'cite',
			'figcaption',
			'figure',
			'mark',
			'nobr',
			'small',
			'time',
			'u',
		],
	],
	// Gone with what is in them: that is no text of the document.
	strip: ['script', 'style', 'iframe', 'object', 'noscript', 'template', 'svg', 'math', 'title'],
};

const PREFIX = defaultSchema.clobberPrefix ?? '';

/** Footnotes carry the prefix already, and their links go to it once. */
function onePrefix() {
	return (tree: Node) => {
		const walk = (node: Node) => {
			const id = node.properties?.id;
			if (typeof id === 'string' && id.startsWith(PREFIX + PREFIX)) {
				node.properties = { ...node.properties, id: id.slice(PREFIX.length) };
			}
			node.children?.forEach(walk);
		};
		walk(tree);
	};
}

/** In this order, and before anything of ours adds to the tree. */
export const safeHtml = [rehypeRaw, [rehypeSanitize, schema], onePrefix] as const;
