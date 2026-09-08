import { describe, expect, it } from 'vitest';

import userService from '../src/service/user-service.js';

describe('userService.add', () => {
	it('validates an invalid mailbox without throwing a ReferenceError', async () => {
		const error = await userService.add({ env: { domain: '[]' } }, {
			email: 'not-an-email',
			type: 1,
			password: 'at-least-six-characters',
		}).catch((value) => value);

		expect(error).toMatchObject({ name: 'BizError' });
		expect(error).not.toBeInstanceOf(ReferenceError);
	});
});
