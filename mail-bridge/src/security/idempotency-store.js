const DEFAULT_TTL_MS = 5 * 60 * 1_000;
const DEFAULT_MAX_ENTRIES = 10_000;

export class IdempotencyStoreError extends Error {
	constructor(code, message, statusCode = 503) {
		super(message);
		this.name = 'IdempotencyStoreError';
		this.code = code;
		this.statusCode = statusCode;
	}
}

/**
 * 业务操作账本。相同 key 与 fingerprint 只执行一次；fingerprint 不同则视为
 * 幂等键冲突。UNCERTAIN 表示下游可能已完成，调用方必须先 reconcile。
 */
export class OperationLedger {
	#entries = new Map();
	#ttlMs;
	#maxEntries;
	#now;

	constructor({
		ttlMs = 365 * 24 * 60 * 60 * 1_000,
		maxEntries = 100_000,
		now = Date.now,
		initialEntries = [],
	} = {}) {
		this.#ttlMs = ttlMs;
		this.#maxEntries = maxEntries;
		this.#now = now;
		for (const [key, entry] of initialEntries) {
			if (entry?.expiresAt > now()) this.#entries.set(key, { ...entry });
		}
	}

	begin(key, fingerprint) {
		assertKey(key);
		assertKey(fingerprint);
		const now = this.#now();
		this.cleanup(now);
		const existing = this.#entries.get(key);
		if (existing) {
			if (existing.fingerprint !== fingerprint) {
				throw new IdempotencyStoreError(
					'IDEMPOTENCY_KEY_CONFLICT',
					'Idempotency key was reused with different input',
					409,
				);
			}
			return { fresh: false, ...existing };
		}
		if (this.#entries.size >= this.#maxEntries) {
			throw new IdempotencyStoreError('IDEMPOTENCY_STORE_FULL', 'Operation ledger capacity reached');
		}
		const entry = { status: 'PROCESSING', fingerprint, result: null, expiresAt: now + this.#ttlMs };
		this.#entries.set(key, entry);
		return { fresh: true, ...entry };
	}

	markDone(key, result = null) {
		return this.#transition(key, ['PROCESSING', 'UNCERTAIN'], 'DONE', result);
	}

	markUncertain(key) {
		return this.#transition(key, ['PROCESSING'], 'UNCERTAIN', null);
	}

	releaseForRetry(key) {
		const entry = this.#entries.get(key);
		if (!entry || entry.status !== 'PROCESSING') return false;
		return this.#entries.delete(key);
	}

	get(key) {
		const entry = this.#entries.get(key);
		return entry ? { ...entry } : null;
	}

	snapshot() {
		return [...this.#entries.entries()].map(([key, entry]) => [key, { ...entry }]);
	}

	cleanup(now = this.#now()) {
		for (const [key, entry] of this.#entries) {
			if (entry.expiresAt <= now) this.#entries.delete(key);
		}
	}

	#transition(key, allowed, status, result) {
		const entry = this.#entries.get(key);
		if (!entry || !allowed.includes(entry.status)) {
			throw new IdempotencyStoreError(
				'INVALID_IDEMPOTENCY_TRANSITION',
				`Cannot move operation to ${status}`,
				409,
			);
		}
		const next = { ...entry, status, result };
		this.#entries.set(key, next);
		return { ...next };
	}
}

/**
 * 进程内短期幂等存储。claim 是同步操作，因此在单个 Node.js 进程内不会出现
 * 检查和写入之间的竞态。多副本部署时应替换成共享的原子存储。
 */
export class IdempotencyStore {
	#entries = new Map();
	#ttlMs;
	#maxEntries;
	#now;

	constructor({
		ttlMs = DEFAULT_TTL_MS,
		maxEntries = DEFAULT_MAX_ENTRIES,
		now = Date.now,
		initialEntries = [],
	} = {}) {
		if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be greater than zero');
		if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
			throw new RangeError('maxEntries must be a positive integer');
		}
		if (typeof now !== 'function') throw new TypeError('now must be a function');

		this.#ttlMs = ttlMs;
		this.#maxEntries = maxEntries;
		this.#now = now;
		for (const [key, expiry] of initialEntries) {
			if (Number.isFinite(expiry) && expiry > now()) this.#entries.set(key, expiry);
		}
	}

	claim(key, { now = this.#now(), ttlMs = this.#ttlMs } = {}) {
		assertKey(key);
		assertTimestamp(now);
		if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be greater than zero');

		this.cleanup(now);
		const currentExpiry = this.#entries.get(key);
		if (currentExpiry !== undefined && currentExpiry > now) return false;
		if (this.#entries.size >= this.#maxEntries) {
			throw new IdempotencyStoreError(
				'IDEMPOTENCY_STORE_FULL',
				'Idempotency store capacity has been reached',
			);
		}

		this.#entries.set(key, now + ttlMs);
		return true;
	}

	has(key, now = this.#now()) {
		assertKey(key);
		assertTimestamp(now);
		const expiry = this.#entries.get(key);
		if (expiry === undefined) return false;
		if (expiry <= now) {
			this.#entries.delete(key);
			return false;
		}
		return true;
	}

	expiresAt(key) {
		assertKey(key);
		return this.#entries.get(key);
	}

	delete(key) {
		assertKey(key);
		return this.#entries.delete(key);
	}

	cleanup(now = this.#now()) {
		assertTimestamp(now);
		let removed = 0;
		for (const [key, expiry] of this.#entries) {
			if (expiry <= now) {
				this.#entries.delete(key);
				removed += 1;
			}
		}
		return removed;
	}

	clear() {
		this.#entries.clear();
	}

	snapshot() {
		return [...this.#entries.entries()];
	}

	get size() {
		return this.#entries.size;
	}
}

function assertKey(key) {
	if (typeof key !== 'string' || key.length === 0) {
		throw new TypeError('idempotency key must be a non-empty string');
	}
}

function assertTimestamp(value) {
	if (!Number.isFinite(value)) throw new TypeError('now must be a finite millisecond timestamp');
}

export default IdempotencyStore;
