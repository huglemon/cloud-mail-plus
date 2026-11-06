/**
 * [INPUT]: 依赖 linkedom 的 parseHTML。
 * [OUTPUT]: 导出 sanitizeOutgoingHtml，把外部 AI 提供的 HTML 收敛到安全标签与属性白名单。
 * [POS]: 外部 AI 草稿的唯一 HTML 入口。只清洗我们即将保存和发送的内容；收件 HTML 保持原样，并以 untrusted 标记返回。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseHTML } from 'linkedom';

const ALLOWED_TAGS = new Set([
	'a', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'small', 'sub', 'sup',
	'p', 'div', 'span', 'br', 'hr',
	'ul', 'ol', 'li',
	'blockquote', 'pre', 'code',
	'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
	'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
	'img',
]);

const DROP_WITH_CONTENT = new Set([
	'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
	'form', 'input', 'button', 'textarea', 'select', 'option', 'optgroup',
	'meta', 'link', 'base', 'template', 'svg', 'math', 'noscript',
]);

const DROP_ATTRIBUTES = new Set([
	'srcdoc', 'formaction', 'background', 'poster', 'xlink:href', 'srcset',
	'action', 'method', 'ping', 'download',
]);

const SAFE_LINK = /^(https?:|mailto:|tel:|#)/i;
const SAFE_IMAGE = /^(https?:|data:image\/(png|jpe?g|gif|webp);base64,)/i;
const DANGEROUS_STYLE = /expression\s*\(|javascript\s*:|behavior\s*:|-moz-binding|@import/i;

function removeComments(node) {
	for (const child of Array.from(node.childNodes || [])) {
		if (child.nodeType === 8) {
			child.remove();
			continue;
		}
		removeComments(child);
	}
}

export function sanitizeOutgoingHtml(value) {
	const input = String(value || '');
	if (!input) return '';

	const { document } = parseHTML(`<html><body>${input}</body></html>`);
	removeComments(document.body);

	for (const element of Array.from(document.body.querySelectorAll('*'))) {
		const tag = element.tagName.toLowerCase();

		if (DROP_WITH_CONTENT.has(tag)) {
			element.remove();
			continue;
		}

		if (!ALLOWED_TAGS.has(tag)) {
			const parent = element.parentNode;
			if (!parent) continue;
			while (element.firstChild) parent.insertBefore(element.firstChild, element);
			element.remove();
			continue;
		}

		for (const attr of Array.from(element.attributes)) {
			const name = attr.name.toLowerCase();
			const valueText = String(attr.value || '');

			if (name.startsWith('on') || DROP_ATTRIBUTES.has(name)) {
				element.removeAttribute(attr.name);
				continue;
			}
			if (name === 'href' && !SAFE_LINK.test(valueText.trim())) {
				element.removeAttribute(attr.name);
				continue;
			}
			if (name === 'src' && !SAFE_IMAGE.test(valueText.trim())) {
				element.removeAttribute(attr.name);
				continue;
			}
			if (name === 'style' && DANGEROUS_STYLE.test(valueText)) {
				element.removeAttribute(attr.name);
			}
		}

		if (tag === 'a') {
			element.setAttribute('rel', 'noopener noreferrer');
		}
	}

	return document.body.innerHTML;
}

export default sanitizeOutgoingHtml;
