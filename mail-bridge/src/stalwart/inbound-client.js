/**
 * [INPUT]: SMTP transporter 投递 MIME；操作账本保留投递结果。
 * [OUTPUT]: InboundClient 投递或核验已有副本，不盲目重发不确定结果。
 * [POS]: Bridge 入站流程；IMAP 核验由 server 注入。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { addIdempotencyHeader, isAmbiguousSocketError } from './mail-marker.js';

function fingerprintOf(rawMime, envelope) {
	return createHash('sha256')
		.update(rawMime)
		.update('\0')
		.update(JSON.stringify(envelope))
		.digest('hex');
}

export class InboundClient {
	constructor({ transporter, ledger, reconcile = null, postDeliver = null }) {
		if (!transporter?.sendMail) throw new TypeError('transporter.sendMail is required');
		if (!ledger?.begin) throw new TypeError('operation ledger is required');
		this.transporter = transporter;
		this.ledger = ledger;
		this.reconcile = reconcile;
		this.postDeliver = postDeliver;
	}

	async ready() {
		if (typeof this.transporter.verify === 'function') await this.transporter.verify();
		return true;
	}

	async deliver({ rawMime, envelopeFrom, recipient, idempotencyKey }) {
		const raw = Buffer.isBuffer(rawMime) ? rawMime : Buffer.from(rawMime);
		const envelope = { from: envelopeFrom || '', to: [recipient] };
		const fingerprint = fingerprintOf(raw, envelope);
		const state = this.ledger.begin(idempotencyKey, fingerprint);

		if (!state.fresh) {
			if (state.status === 'DONE') return { duplicate: true, ...state.result };
			if (state.status === 'UNCERTAIN' && this.reconcile) {
				const reconciled = await this.reconcile({ recipient, idempotencyKey, fingerprint, rawMime: raw });
				if (reconciled === true || reconciled?.found) {
					const result = reconciled === true ? {} : reconciled;
					this.ledger.markDone(idempotencyKey, result);
					return { duplicate: true, ...result };
				}
			}
			const error = new Error(`Delivery is already ${state.status}`);
			error.code = state.status === 'UNCERTAIN' ? 'DELIVERY_UNCERTAIN' : 'DELIVERY_IN_PROGRESS';
			throw error;
		}

		let accepted = false;
		try {
			const info = await this.transporter.sendMail({
				envelope,
				raw: addIdempotencyHeader(raw, idempotencyKey),
			});
			accepted = true;
			const placement = await this.postDeliver?.({ recipient, idempotencyKey, fingerprint, rawMime: raw });
			if (placement && placement.found === false) {
				const error = new Error('Inbound message was accepted but could not be placed in INBOX');
				error.code = 'INBOUND_PLACEMENT_PENDING';
				throw error;
			}
			const result = { messageId: info?.messageId ?? null, accepted: info?.accepted ?? [] };
			this.ledger.markDone(idempotencyKey, result);
			return { duplicate: false, ...result };
		} catch (error) {
			if (accepted || isAmbiguousSocketError(error)) this.ledger.markUncertain(idempotencyKey);
			else this.ledger.releaseForRetry(idempotencyKey);
			throw error;
		}
	}
}

export { fingerprintOf };

export default InboundClient;
