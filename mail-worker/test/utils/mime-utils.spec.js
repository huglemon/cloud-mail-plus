import { describe, expect, it } from 'vitest';
import { isReferencedCid, normalizeContentId, normalizeDisposition } from '../../src/utils/mime-utils';

describe('MIME inline and attachment metadata', () => {
	it('normalizes Xiaoman-style CID values before matching', () => {
		expect(normalizeContentId('<XMCID36e01d61-2baa-474b-8108-837448454b41>'))
			.toBe('xmcid36e01d61-2baa-474b-8108-837448454b41');
		expect(isReferencedCid('<XMCID36e01d61-2baa-474b-8108-837448454b41>', 'cid:xmcid36e01d61-2baa-474b-8108-837448454b41'))
			.toBe(true);
	});

	it('preserves the MIME disposition used to distinguish files from inline resources', () => {
		expect(normalizeDisposition('attachment; filename="报价单.pdf"')).toBe('attachment');
		expect(normalizeDisposition('inline; filename="image.png"')).toBe('inline');
	});
});
