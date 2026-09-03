import { describe, it } from 'vitest';

// The old test asserted the starter-template response "Hello World!", which is
// unrelated to this application. Keep the integration-test requirement visible
// without making the safe unit-test command depend on a remote Worker.
describe.skip('Cloud Mail Worker runtime integration', () => {
	it('serves the built Vue application and API routes in local Miniflare', () => {
		// Added with the dedicated Worker-runtime test harness in Task 2.
	});
});
