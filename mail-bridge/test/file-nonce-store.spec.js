import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileNonceStore } from '../src/security/file-nonce-store.js';

const directories = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('persistent nonce store', () => {
	it('rejects a replay after process-style re-instantiation', () => {
		const directory = mkdtempSync(join(tmpdir(), 'bridge-nonce-'));
		directories.push(directory);
		const path = join(directory, 'nonces.json');
		const now = Date.now();
		const first = new FileNonceStore({ path, now: () => now });
		expect(first.claim('captured-nonce')).toBe(true);

		const second = new FileNonceStore({ path, now: () => now + 1_000 });
		expect(second.claim('captured-nonce')).toBe(false);
	});
});
