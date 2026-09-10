import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	receive: vi.fn(),
	completeReceive: vi.fn(),
	claimPostReceive: vi.fn(),
	completePostReceive: vi.fn(),
	releasePostReceive: vi.fn(),
	enqueueInboundSync: vi.fn(),
	selectPrincipalState: vi.fn(),
	forward: vi.fn(),
	sendEmailToBot: vi.fn(),
	selectAccount: vi.fn(),
	selectUser: vi.fn(),
}));

vi.mock('../../src/service/email-service', () => ({
	default: {
		receive: mocks.receive,
		completeReceive: mocks.completeReceive,
		claimPostReceive: mocks.claimPostReceive,
		completePostReceive: mocks.completePostReceive,
		releasePostReceive: mocks.releasePostReceive,
	},
}));
vi.mock('../../src/service/inbound-sync-service', () => ({
	enqueueInboundSync: mocks.enqueueInboundSync,
}));
vi.mock('../../src/service/account-provisioning-service', () => ({
	selectPrincipalState: mocks.selectPrincipalState,
}));
vi.mock('../../src/service/forward-service', () => ({
	default: { forward: mocks.forward },
}));
vi.mock('../../src/service/telegram-service', () => ({
	default: { sendEmailToBot: mocks.sendEmailToBot },
}));
vi.mock('../../src/service/raw-email-service', () => ({
	readRawMimeBytes: vi.fn(async stream => new Uint8Array(await new Response(stream).arrayBuffer())),
	storeRawEmail: vi.fn(async () => ({ rawKey: 'raw-mail/test.eml', sourceKey: 'source-1' })),
}));
vi.mock('../../src/service/account-service', () => ({
	default: { selectByEmailIncludeDel: mocks.selectAccount },
}));
vi.mock('../../src/service/user-service', () => ({
	default: { selectByIdIncludeDel: mocks.selectUser },
}));
vi.mock('../../src/service/role-service', () => ({
	default: {
		selectByUserId: vi.fn(async () => ({ banEmail: '', availDomain: '*' })),
		hasAvailDomainPerm: vi.fn(() => true),
		isBanEmail: vi.fn(() => false),
	},
}));
vi.mock('../../src/service/setting-service', () => ({
	default: {
		query: vi.fn(async () => ({
			receive: 0,
			tgChatId: 'chat-id',
			tgBotStatus: 0,
			ruleEmail: '',
			ruleType: 0,
			r2Domain: '',
			noRecipient: 0,
		})),
	},
}));
vi.mock('../../src/service/att-service', () => ({ default: { addAtt: vi.fn() } }));

const { email } = await import('../../src/email/email.js');

function message() {
	const raw = new TextEncoder().encode([
		'From: sender@example.com',
		'To: owner@charcoalgo.com',
		'Subject: Queue retry',
		'Message-ID: <queue-retry@example.com>',
		'Date: Thu, 03 Sep 2026 05:00:00 +0000',
		'',
		'body',
	].join('\r\n'));
	return {
		from: 'bounce@example.com',
		to: 'owner@charcoalgo.com',
		headers: new Headers({ date: 'Thu, 03 Sep 2026 05:00:00 +0000' }),
		raw: new Blob([raw]).stream(),
		setReject: vi.fn(),
	};
}

describe('inbound enqueue ordering and retry recovery', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.selectAccount.mockResolvedValue({ accountId: 10, userId: 20, email: 'owner@charcoalgo.com' });
		mocks.selectUser.mockResolvedValue({ userId: 20, email: 'login@example.com' });
		mocks.receive
			.mockResolvedValueOnce({ emailId: 1, accountId: 10, userId: 20, status: 6 })
			.mockResolvedValueOnce({
				emailId: 1,
				accountId: 10,
				userId: 20,
				status: 0,
				duplicate: true,
				postReceiveState: 'PENDING',
			});
		mocks.completeReceive.mockResolvedValue({
			emailId: 1,
			accountId: 10,
			userId: 20,
			status: 0,
			postReceiveState: 'PENDING',
		});
		mocks.claimPostReceive.mockResolvedValue({ emailId: 1, postReceiveState: 'PROCESSING' });
		mocks.enqueueInboundSync
			.mockRejectedValueOnce(new Error('queue temporarily unavailable'))
			.mockResolvedValueOnce({ enqueued: true });
	});

	function prepareSingleSuccessfulDelivery() {
		mocks.receive.mockReset().mockResolvedValue({ emailId: 1, accountId: 10, userId: 20, status: 6 });
		mocks.completeReceive.mockReset().mockResolvedValue({
			emailId: 1, accountId: 10, userId: 20, status: 0, postReceiveState: 'PENDING',
		});
		mocks.claimPostReceive.mockReset().mockResolvedValue({ emailId: 1, postReceiveState: 'PROCESSING' });
		mocks.completePostReceive.mockReset().mockResolvedValue(undefined);
		mocks.enqueueInboundSync.mockReset().mockResolvedValue({ enqueued: true });
	}

	it('queues an active Stalwart mailbox when the runtime allowlist is absent', async () => {
		prepareSingleSuccessfulDelivery();
		mocks.selectPrincipalState.mockResolvedValue({
			desiredState: 'ACTIVE', actualState: 'ACTIVE', principalId: 'h',
		});

		await email(message(), { admin: 'admin@example.com', r2: {}, STALWART_DOMAINS: '' }, {});

		expect(mocks.receive.mock.calls[0][1]).toMatchObject({
			stalwartSyncStatus: 'PENDING', stalwartSyncError: '',
		});
		expect(mocks.enqueueInboundSync).toHaveBeenCalledOnce();
	});

	it('keeps a Cloud Mail-only mailbox skipped when it has no active principal', async () => {
		prepareSingleSuccessfulDelivery();
		mocks.selectPrincipalState.mockResolvedValue(null);

		await email(message(), { admin: 'admin@example.com', r2: {}, STALWART_DOMAINS: '' }, {});

		expect(mocks.receive.mock.calls[0][1]).toMatchObject({
			stalwartSyncStatus: 'SKIPPED', stalwartSyncError: 'UNMANAGED_DOMAIN',
		});
		expect(mocks.enqueueInboundSync).not.toHaveBeenCalled();
	});

	it('queues an admin-owned business mailbox while excluding only the admin mailbox itself', async () => {
		prepareSingleSuccessfulDelivery();
		mocks.selectAccount.mockResolvedValue({ accountId: 10, userId: 1, email: 'kent@charcoalgo.com' });
		mocks.selectUser.mockResolvedValue({ userId: 1, email: 'admin@inwindoverseas.com' });
		mocks.selectPrincipalState.mockResolvedValue({
			desiredState: 'ACTIVE', actualState: 'ACTIVE', principalId: 'f',
		});

		await email(message(), {
			admin: 'admin@inwindoverseas.com', r2: {}, STALWART_DOMAINS: 'charcoalgo.com',
		}, {});

		expect(mocks.receive.mock.calls[0][1]).toMatchObject({
			stalwartSyncStatus: 'PENDING', stalwartSyncError: '',
		});
		expect(mocks.enqueueInboundSync).toHaveBeenCalledOnce();
	});

	it('runs post-receive side effects after a failed enqueue is repaired by Email Routing retry', async () => {
		const env = { admin: 'admin@example.com', STALWART_DOMAIN: 'charcoalgo.com', r2: {} };
		const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

		try {
			await expect(email(message(), env, {})).rejects.toThrow('queue temporarily unavailable');
			expect(mocks.receive.mock.calls[0][1]).toMatchObject({ envelopeFrom: 'bounce@example.com' });
			expect(mocks.sendEmailToBot).not.toHaveBeenCalled();

			await expect(email(message(), env, {})).resolves.toBeUndefined();
			expect(mocks.enqueueInboundSync).toHaveBeenCalledTimes(2);
			expect(mocks.sendEmailToBot).toHaveBeenCalledOnce();
			expect(mocks.completePostReceive).toHaveBeenCalledWith({ env }, 1);
			expect(mocks.enqueueInboundSync.mock.invocationCallOrder[1])
				.toBeLessThan(mocks.sendEmailToBot.mock.invocationCallOrder[0]);
		} finally {
			errorLog.mockRestore();
		}
	});
});
