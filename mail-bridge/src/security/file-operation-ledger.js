import {
	chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { OperationLedger } from './idempotency-store.js';

function readEntries(path) {
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8'));
		return Array.isArray(parsed?.entries)
			? parsed.entries.map(([key, entry]) => [
				key,
				entry?.status === 'PROCESSING' ? { ...entry, status: 'UNCERTAIN' } : entry,
			])
			: [];
	} catch (error) {
		if (error.code === 'ENOENT') return [];
		throw new Error(`Unable to read operation ledger: ${error.message}`);
	}
}

/**
 * 单实例 Bridge 的持久化操作账本。同步原子替换保证进程在调用下游前已记录
 * PROCESSING。Compose 固定为一个副本；扩容时必须替换为共享原子存储。
 */
export class FileOperationLedger extends OperationLedger {
	constructor({ path, ...options }) {
		if (!path) throw new TypeError('ledger path is required');
		super({ ...options, initialEntries: readEntries(path) });
		this.path = path;
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	}

	begin(key, fingerprint) {
		const result = super.begin(key, fingerprint);
		if (result.fresh) this.persist();
		return result;
	}

	markDone(key, result) {
		const entry = super.markDone(key, result);
		this.persist();
		return entry;
	}

	markUncertain(key) {
		const entry = super.markUncertain(key);
		this.persist();
		return entry;
	}

	releaseForRetry(key) {
		const removed = super.releaseForRetry(key);
		if (removed) this.persist();
		return removed;
	}

	persist() {
		const temporary = `${this.path}.tmp-${process.pid}`;
		writeFileSync(temporary, JSON.stringify({ version: 1, entries: this.snapshot() }), {
			encoding: 'utf8',
			mode: 0o600,
		});
		chmodSync(temporary, 0o600);
		const fd = openSync(temporary, 'r');
		try { fsyncSync(fd); } finally { closeSync(fd); }
		renameSync(temporary, this.path);
		const directoryFd = openSync(dirname(this.path), 'r');
		try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
	}
}

export default FileOperationLedger;
