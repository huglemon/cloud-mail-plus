import { beforeEach, describe, expect, it, vi } from 'vitest';

import { migrateStalwartProvisioning } from '../src/init/stalwart-provisioning-schema.js';
import { requestProvisioning } from '../src/service/account-provisioning-service.js';
import {
	consumeProvisioningBatch,
	dispatchDueProvisioningJobs,
	provisioningMessage,
} from '../src/service/provisioning-queue-service.js';
import { dispatchQueue } from '../src/service/queue-dispatcher.js';
import { createProvisioningTestDb } from './helpers/test-db.js';

let testDb;

beforeEach(async () => {
	testDb = createProvisioningTestDb();
	testDb.sqlite.prepare(`
		INSERT INTO account (account_id, user_id, email, is_del)
		VALUES (1, 10, 'owner@charcoalgo.com', 0)
	`).run();
	await migrateStalwartProvisioning(testDb.d1);
});

function queueItem(body) {
	return { body, ack: vi.fn(), retry: vi.fn() };
}

async function createJob(action = 'CREATE', state = null) {
	if (state) {
		testDb.sqlite.prepare(`
			UPDATE mail_principal_link
			SET stalwart_principal_id = 'principal-1', desired_state = ?, actual_state = ?
			WHERE account_id = 1
		`).run(state, state);
	}
	return requestProvisioning(testDb.d1, { accountId: 1, action, generation: 1 });
}

describe('provisioning Queue contract', () => {
	it('builds a minimal message without mailbox or credential data', async () => {
		const job = await createJob();
		const message = provisioningMessage(job);

		expect(message).toEqual({
			version: 1,
			jobId: job.jobId,
			idempotencyKey: job.idempotencyKey,
		});
		expect(JSON.stringify(message)).not.toContain('owner@charcoalgo.com');
		expect(Object.keys(message).sort()).toEqual(['idempotencyKey', 'jobId', 'version']);
	});

	it('claims CREATE, reads truth from D1, calls Bridge, records success, and acks', async () => {
		const job = await createJob();
		const message = queueItem(provisioningMessage(job));
		const deliver = vi.fn().mockResolvedValue({
			principalId: 'principal-created',
			credentialState: 'UNKNOWN',
		});

		await consumeProvisioningBatch({ messages: [message] }, { db: testDb.d1 }, { deliver });

		expect(deliver).toHaveBeenCalledWith(expect.anything(), {
			action: 'CREATE',
			email: 'owner@charcoalgo.com',
			generation: 1,
			idempotencyKey: job.idempotencyKey,
			principalId: null,
		});
		expect(message.ack).toHaveBeenCalledOnce();
		expect(message.retry).not.toHaveBeenCalled();
		expect(testDb.sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(job.jobId).status)
			.toBe('SUCCEEDED');
		expect(testDb.sqlite.prepare(`
			SELECT actual_state, stalwart_principal_id FROM mail_principal_link WHERE account_id = 1
		`).get()).toMatchObject({ actual_state: 'ACTIVE', stalwart_principal_id: 'principal-created' });
	});

	it.each([
		['SUSPEND', 'ACTIVE'],
		['RESUME', 'SUSPENDED'],
		['DELETE', 'ACTIVE'],
	])('passes the persisted principal to %s', async (action, state) => {
		const job = await createJob(action, state);
		const message = queueItem(provisioningMessage(job));
		const deliver = vi.fn().mockResolvedValue({ principalId: 'principal-1' });

		await consumeProvisioningBatch({ messages: [message] }, { db: testDb.d1 }, { deliver });

		expect(deliver).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
			action,
			principalId: 'principal-1',
			email: null,
		}));
		expect(message.ack).toHaveBeenCalledOnce();
	});

	it('records retryable business failure then acks for outbox redelivery', async () => {
		const job = await createJob();
		const message = queueItem(provisioningMessage(job));
		const error = Object.assign(new Error('temporary Bridge failure'), {
			code: 'BRIDGE_HTTP_503', retryable: true, permanent: false,
		});

		await consumeProvisioningBatch({ messages: [message] }, { db: testDb.d1 }, {
			deliver: vi.fn().mockRejectedValue(error),
		});

		expect(message.ack).toHaveBeenCalledOnce();
		expect(message.retry).not.toHaveBeenCalled();
		expect(testDb.sqlite.prepare(`
			SELECT status, attempts FROM provisioning_job WHERE job_id = ?
		`).get(job.jobId)).toMatchObject({ status: 'RETRY_WAIT', attempts: 1 });
	});

	it('records permanent business failure then acks', async () => {
		const job = await createJob();
		const message = queueItem(provisioningMessage(job));
		const error = Object.assign(new Error('domain is unmanaged'), {
			code: 'DOMAIN_NOT_MANAGED', retryable: false, permanent: true,
		});

		await consumeProvisioningBatch({ messages: [message] }, { db: testDb.d1 }, {
			deliver: vi.fn().mockRejectedValue(error),
		});

		expect(message.ack).toHaveBeenCalledOnce();
		expect(message.retry).not.toHaveBeenCalled();
		expect(testDb.sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(job.jobId).status)
			.toBe('FAILED_MANUAL');
	});

	it('retries only when D1 cannot reliably record the Bridge failure', async () => {
		const job = await createJob();
		const message = queueItem(provisioningMessage(job));
		const error = Object.assign(new Error('temporary Bridge failure'), { retryable: true });
		const recordFailure = vi.fn().mockRejectedValue(new Error('D1 unavailable'));

		await consumeProvisioningBatch({ messages: [message] }, { db: testDb.d1 }, {
			deliver: vi.fn().mockRejectedValue(error),
			recordFailure,
		});

		expect(message.retry).toHaveBeenCalledOnce();
		expect(message.ack).not.toHaveBeenCalled();
	});

	it('acks malformed and stale messages without calling Bridge', async () => {
		const job = await createJob();
		const malformed = queueItem({
			...provisioningMessage(job),
			email: 'must-not-be-in-queue@charcoalgo.com',
		});
		const stale = queueItem({
			...provisioningMessage(job),
			idempotencyKey: 'provisioning:wrong',
		});
		const deliver = vi.fn();

		await consumeProvisioningBatch({ messages: [malformed, stale] }, { db: testDb.d1 }, { deliver });

		expect(malformed.ack).toHaveBeenCalledOnce();
		expect(stale.ack).toHaveBeenCalledOnce();
		expect(deliver).not.toHaveBeenCalled();
	});

	it('lets the state machine cancel a stale generation before any Bridge call', async () => {
		const job = await createJob();
		testDb.sqlite.prepare(`
			UPDATE mail_principal_link
			SET generation = 2, desired_state = 'ACTIVE', actual_state = 'ACTIVE'
			WHERE account_id = 1
		`).run();
		const message = queueItem(provisioningMessage(job));
		const deliver = vi.fn();

		await consumeProvisioningBatch({ messages: [message] }, { db: testDb.d1 }, { deliver });

		expect(message.ack).toHaveBeenCalledOnce();
		expect(deliver).not.toHaveBeenCalled();
		expect(testDb.sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(job.jobId).status)
			.toBe('CANCELLED_STALE');
	});

	it('retries when a successful Bridge call cannot be recorded in D1', async () => {
		const job = await createJob();
		const message = queueItem(provisioningMessage(job));

		await consumeProvisioningBatch({ messages: [message] }, { db: testDb.d1 }, {
			deliver: vi.fn().mockResolvedValue({ principalId: 'principal-created' }),
			recordSuccess: vi.fn().mockRejectedValue(new Error('D1 unavailable')),
		});

		expect(message.retry).toHaveBeenCalledOnce();
		expect(message.ack).not.toHaveBeenCalled();
	});

	it('resends PENDING and due RETRY_WAIT jobs without changing their state', async () => {
		const pending = await createJob();
		const send = vi.fn().mockResolvedValue(undefined);

		await expect(dispatchDueProvisioningJobs({ db: testDb.d1, PROVISIONING_QUEUE: { send } }, {
			now: new Date('2026-09-03T00:00:00.000Z'),
		})).resolves.toMatchObject({ dispatched: 1, failed: 0 });
		expect(send).toHaveBeenCalledWith(provisioningMessage(pending));
		expect(testDb.sqlite.prepare('SELECT status FROM provisioning_job WHERE job_id = ?').get(pending.jobId).status)
			.toBe('PENDING');
	});

	it('continues dispatching due jobs after one Queue send fails', async () => {
		const first = await createJob();
		testDb.sqlite.prepare(`
			INSERT INTO account (account_id, user_id, email, is_del)
			VALUES (2, 11, 'second@charcoalgo.com', 0)
		`).run();
		const second = await requestProvisioning(testDb.d1, {
			accountId: 2, action: 'CREATE', generation: 1,
		});
		const send = vi.fn()
			.mockRejectedValueOnce(new Error('Queue unavailable'))
			.mockResolvedValueOnce(undefined);

		await expect(dispatchDueProvisioningJobs({ db: testDb.d1, PROVISIONING_QUEUE: { send } }))
			.resolves.toEqual({ dispatched: 1, failed: 1 });
		expect(send).toHaveBeenNthCalledWith(1, provisioningMessage(first));
		expect(send).toHaveBeenNthCalledWith(2, provisioningMessage(second));
	});

	it('adds explicit provisioning queue dispatch without changing existing routes', async () => {
		const consumeProvisioning = vi.fn().mockResolvedValue('provisioned');
		await expect(dispatchQueue(
			{ queue: 'custom-provisioning' },
			{ PROVISIONING_QUEUE_NAME: 'custom-provisioning' },
			{
				consumeInbound: vi.fn(),
				consumeProvisioning,
				consumeEmailEvents: vi.fn(),
			},
		)).resolves.toBe('provisioned');
		expect(consumeProvisioning).toHaveBeenCalledOnce();
	});
});
