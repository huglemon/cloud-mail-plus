import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileOperationLedger } from '../src/security/file-operation-ledger.js';

const directories = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('persistent operation ledger', () => {
	it('retains DONE state across process-style re-instantiation without storing payloads', () => {
		const directory = mkdtempSync(join(tmpdir(), 'bridge-ledger-'));
		directories.push(directory);
		const path = join(directory, 'operations.json');
		const first = new FileOperationLedger({ path });
		first.begin('inbound:1', 'fingerprint-1');
		first.markDone('inbound:1', { messageId: 'smtp-1' });

		const second = new FileOperationLedger({ path });
		expect(second.begin('inbound:1', 'fingerprint-1')).toMatchObject({
			fresh: false,
			status: 'DONE',
			result: { messageId: 'smtp-1' },
		});
		expect(readFileSync(path, 'utf8')).not.toContain('mail body');
	});

	it('loads interrupted PROCESSING operations as UNCERTAIN', () => {
		const directory = mkdtempSync(join(tmpdir(), 'bridge-ledger-'));
		directories.push(directory);
		const path = join(directory, 'operations.json');
		const first = new FileOperationLedger({ path });
		first.begin('rotate:1', 'fingerprint-1');

		const second = new FileOperationLedger({ path });
		expect(second.begin('rotate:1', 'fingerprint-1')).toMatchObject({
			fresh: false,
			status: 'UNCERTAIN',
		});
	});
});
