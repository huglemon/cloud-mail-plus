import { describe, expect, it } from 'vitest';
import {
	isManagedMailDomain,
	normalizeMailDomain,
	parseManagedMailDomains,
} from '../../src/utils/mail-domain-utils.js';

describe('managed Stalwart mail domains', () => {
	it('parses and deduplicates the multi-domain setting', () => {
		expect(parseManagedMailDomains({
			STALWART_DOMAINS: ' CharcoalGo.com, handanyimucharcoal.com, charcoalgo.com. ',
		})).toEqual(['charcoalgo.com', 'handanyimucharcoal.com']);
	});

	it('falls back to the legacy single-domain setting', () => {
		expect(parseManagedMailDomains({ STALWART_DOMAIN: 'CHARCOALGO.COM' }))
			.toEqual(['charcoalgo.com']);
	});

	it('matches domains case-insensitively', () => {
		expect(isManagedMailDomain(
			{ STALWART_DOMAINS: 'charcoalgo.com,handanyimucharcoal.com' },
			'HANDANYIMUCHARCOAL.COM.',
		)).toBe(true);
	});

	it('rejects malformed domains', () => {
		expect(() => normalizeMailDomain('user@example.com')).toThrow();
		expect(() => parseManagedMailDomains({ STALWART_DOMAINS: 'charcoalgo.com,not valid' })).toThrow();
	});
});
