import { describe, expect, it } from 'vitest';
import emailService from '../../src/service/email-service';
import { attConst } from '../../src/const/entity-const';

describe('inbound CID image rewriting', () => {
	it('rewrites Xiaoman CID references and marks the referenced part as embedded', () => {
		const image = {
			key: 'attachments/inline-image.png',
			contentId: 'xmcid36e01d61-2baa-474b-8108-837448454b41',
			type: 0,
		};
		const html = '<p>报价单</p><img src="cid:XMCID36e01d61-2baa-474b-8108-837448454b41">';

		const result = emailService.imgReplace(html, [image], 'https://objects.example.com');

		expect(result).toContain('src="{{domain}}attachments/inline-image.png"');
		expect(result).not.toContain('cid:');
		expect(image.type).toBe(attConst.type.EMBED);
	});
});
