import { createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import {
	addIdempotencyHeader, IDEMPOTENCY_HEADER, isAmbiguousSocketError, markerForKey,
} from './mail-marker.js';

function appendFingerprint(rawMime, account) {
	return createHash('sha256').update(rawMime).update('\0').update(account).digest('hex');
}

async function searchMarker(client, marker) {
	const criteria = { header: { [IDEMPOTENCY_HEADER]: marker } };
	const indexed = await client.search(criteria, { uid: true });
	if (indexed.length > 0) return indexed;

	// Stalwart may not index custom headers immediately. Scan only recent headers
	// so reconciliation remains bounded without trusting the spam folder state.
	const allUids = await client.search({ all: true }, { uid: true });
	const recentUids = allUids.slice(-50);
	const matches = [];
	for await (const message of client.fetch(recentUids, { source: true }, { uid: true })) {
		const source = message.source?.toString('utf8') ?? '';
		if (new RegExp(`^${IDEMPOTENCY_HEADER}:\\s*${marker}\\s*$`, 'im').test(source)) {
			matches.push(message.uid);
		}
	}
	return matches;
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
			const uids = await searchMarker(client, markerForKey(idempotencyKey));
			return { found: uids.length > 0, uid: uids.at(-1) ?? null, mailbox: mailboxPath };
		} finally {
			lock?.release();
			try { await client.logout(); } catch { client.close?.(); }
		}
	}

	async ensureInInbox({ account, idempotencyKey, attempts = 5, delayMs = 300 }) {
		const client = this.clientFactory({
			...this.connection,
			auth: { user: `${account}%${this.impersonator}`, pass: this.password },
			logger: false,
		});
		let lock;
		try {
			await client.connect();
			const mailboxes = await client.list();
			const inboxPath = mailboxes.find(({ specialUse }) => specialUse === '\\Inbox')?.path ?? 'INBOX';
			const junkPath = mailboxes.find(({ specialUse }) => specialUse === '\\Junk')?.path ?? 'Junk';
			const marker = markerForKey(idempotencyKey);

			for (let attempt = 0; attempt < attempts; attempt += 1) {
				lock = await client.getMailboxLock(inboxPath);
				try {
					const inboxUids = await searchMarker(client, marker);
					if (inboxUids.length > 0) {
						return { found: true, uid: inboxUids.at(-1), mailbox: inboxPath, moved: false };
					}
				} finally {
					lock.release();
					lock = null;
				}

				lock = await client.getMailboxLock(junkPath);
				try {
					const junkUids = await searchMarker(client, marker);
					if (junkUids.length > 0) {
						const uid = junkUids.at(-1);
						await client.messageMove(uid, inboxPath, { uid: true });
						return { found: true, uid, mailbox: inboxPath, moved: true };
					}
				} finally {
					lock.release();
					lock = null;
				}

				if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
			}
			return { found: false, uid: null, mailbox: inboxPath, moved: false };
		} finally {
			lock?.release();
			try { await client.logout(); } catch { client.close?.(); }
		}
	}
}

export { appendFingerprint };

export default SentClient;
