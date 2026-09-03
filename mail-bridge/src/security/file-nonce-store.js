import {
	chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { IdempotencyStore } from './idempotency-store.js';

function readEntries(path) {
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8'));
		return Array.isArray(parsed?.entries) ? parsed.entries : [];
	} catch (error) {
		if (error.code === 'ENOENT') return [];
		throw new Error(`Unable to read nonce store: ${error.message}`);
	}
}

export class FileNonceStore extends IdempotencyStore {
	constructor({ path, ...options }) {
		if (!path) throw new TypeError('nonce store path is required');
		super({ ...options, initialEntries: readEntries(path) });
		this.path = path;
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	}

	claim(key, options) {
		const claimed = super.claim(key, options);
		if (claimed) this.persist();
		return claimed;
	}

	persist() {
		const temporary = `${this.path}.tmp-${process.pid}`;
		writeFileSync(temporary, JSON.stringify({ version: 1, entries: this.snapshot() }), {
			encoding: 'utf8', mode: 0o600,
		});
		chmodSync(temporary, 0o600);
		const fd = openSync(temporary, 'r');
		try { fsyncSync(fd); } finally { closeSync(fd); }
		renameSync(temporary, this.path);
		const directoryFd = openSync(dirname(this.path), 'r');
		try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
	}
}

export default FileNonceStore;
