const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeMailDomain(value) {
	const domain = String(value || '').trim().toLowerCase().replace(/\.$/, '');
	if (!DOMAIN_PATTERN.test(domain)) throw new TypeError('mail domain is invalid');
	return domain;
}

export function parseManagedMailDomains(env = {}) {
	const raw = env.STALWART_DOMAINS ?? env.STALWART_DOMAIN ?? '';
	const domains = String(raw).split(',').map((value) => value.trim()).filter(Boolean);
	if (domains.length === 0) return [];
	return [...new Set(domains.map(normalizeMailDomain))];
}

export function isManagedMailDomain(env, domain) {
	const normalized = String(domain || '').trim().toLowerCase().replace(/\.$/, '');
	return parseManagedMailDomains(env).includes(normalized);
}
