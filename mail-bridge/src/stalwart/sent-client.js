import { createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import {
	addIdempotencyHeader, IDEMPOTENCY_HEADER, isAmbiguousSocketError, markerForKey,
} from './mail-marker.js';

function appendFingerprint(rawMime, account) {
	return createHash('sha256').update(rawMime).update('\0').update(account).digest('hex');
}

export class SentClient {
	constructor({ host, port, impersonator, password, ledger, clientFactory } = {}) {
		if (!host || !impersonator || !password) throw new TypeError('IMAP connection credentials are required');
		if (!ledger?.begin) throw new TypeError('operation ledger is required');
		this.connection = { host, port: port ?? 143, secure: false, doSTARTTLS: false };
		this.impersonator = impersonator;
		this.password = password;
		this.ledger = ledger;
		this.clientFactory = clientFactory ?? ((options) => new ImapFlow(options));
	}

	async ready() {
		const client = this.clientFactory({
			...this.connection,
			auth: { user: this.impersonator, pass: this.password },
			logger: false,
		});
		try {
			await client.connect();
			return true;
		} finally {
			try {
				await client.logout();
			} catch {
				client.close?.();
			}
		}
	}

	async append({ account, rawMime, idempotencyKey }) {
		const raw = Buffer.isBuffer(rawMime) ? rawMime : Buffer.from(rawMime);
		const fingerprint = appendFingerprint(raw, account);
		const state = this.ledger.begin(idempotencyKey, fingerprint);
		if (!state.fresh) {
			if (state.status === 'DONE') return { duplicate: true, ...state.result };
			if (state.status === 'UNCERTAIN') {
				const reconciled = await this.findByIdempotency({ account, idempotencyKey, mailbox: 'Sent' });
				if (reconciled.found) {
					const result = { uid: reconciled.uid, mailbox: reconciled.mailbox };
					this.ledger.markDone(idempotencyKey, result);
					return { duplicate: true, ...result };
				}
				const error = new Error('Sent append outcome is uncertain and needs retry or manual review');
				error.code = 'SENT_APPEND_UNCERTAIN';
				error.statusCode = 409;
				throw error;
			}
			const error = new Error(`Sent append is already ${state.status}`);
			error.code = 'SENT_APPEND_IN_PROGRESS';
			throw error;
		}

		const client = this.clientFactory({
			...this.connection,
			auth: {
				user: `${account}%${this.impersonator}`,
				pass: this.password,
			},
			logger: false,
		});
		try {
			await client.connect();
			const mailboxes = await client.list();
			const sentMailbox = mailboxes.find(({ specialUse }) => specialUse === '\\Sent')?.path ?? 'Sent';
			const response = await client.append(
				sentMailbox,
				addIdempotencyHeader(raw, idempotencyKey),
				['\\Seen'],
			);
			const result = { uid: response?.uid ?? null, mailbox: sentMailbox };
			this.ledger.markDone(idempotencyKey, result);
			return { duplicate: false, ...result };
		} catch (error) {
			if (isAmbiguousSocketError(error)) this.ledger.markUncertain(idempotencyKey);
			else this.ledger.releaseForRetry(idempotencyKey);
			throw error;
		} finally {
			try {
				await client.logout();
			} catch {
				client.close?.();
			}
		}
	}

	async findByIdempotency({ account, idempotencyKey, mailbox = 'INBOX' }) {
		const client = this.clientFactory({
			...this.connection,
			auth: { user: `${account}%${this.impersonator}`, pass: this.password },
			logger: false,
		});
		let lock;
		try {
			await client.connect();
			let mailboxPath = mailbox;
			if (mailbox === 'Sent') {
				const mailboxes = await client.list();
				mailboxPath = mailboxes.find(({ specialUse }) => specialUse === '\\Sent')?.path ?? 'Sent';
			}
			lock = await client.getMailboxLock(mailboxPath);
			const uids = await client.search({
				header: { [IDEMPOTENCY_HEADER]: markerForKey(idempotencyKey) },
			}, { uid: true });
			return { found: uids.length > 0, uid: uids.at(-1) ?? null, mailbox: mailboxPath };
		} finally {
			lock?.release();
			try { await client.logout(); } catch { client.close?.(); }
		}
	}
}

export { appendFingerprint };

export default SentClient;
