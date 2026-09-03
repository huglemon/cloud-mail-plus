export function normalizeContentId(value) {
	return String(value || '')
		.trim()
		.replace(/^cid:/i, '')
		.replace(/^<|>$/g, '')
		.trim()
		.toLowerCase();
}

export function normalizeDisposition(value) {
	const disposition = String(value || '').trim().toLowerCase();
	return disposition.split(';', 1)[0] || '';
}

export function isReferencedCid(contentId, cid) {
	const normalizedContentId = normalizeContentId(contentId);
	const normalizedCid = normalizeContentId(cid);
	return Boolean(normalizedContentId && normalizedCid && normalizedContentId === normalizedCid);
}
