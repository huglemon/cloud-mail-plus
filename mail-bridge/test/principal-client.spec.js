import { describe, expect, it, vi } from 'vitest';
import {
	MIN_PASSWORD_LENGTH,
	PrincipalClient,
	PrincipalClientError,
	StalwartPrincipalClient,
	generatePassword,
	normalizeDomain,
	normalizeMailbox,
	resumedPermissions,
	suspendedPermissions,
} from '../src/stalwart/principal-client.js';

const DOMAIN = { id: 'domain-b', name: 'charcoalgo.com', isEnabled: true, directoryId: null };
const ACCOUNT = {
	id: 'account-c',
	'@type': 'User',
	name: 'alice',
	domainId: DOMAIN.id,
	emailAddress: 'alice@charcoalgo.com',
	credentials: {
		0: { '@type': 'Password', credentialId: 'a', secret: '****' },
		1: { '@type': 'AppPassword', credentialId: 'b', secret: '****' },
	},
	roles: { '@type': 'User' },
	permissions: { '@type': 'Inherit' },
	quotas: {},
	aliases: {},
	encryptionAtRest: { '@type': 'Disabled' },
};

function response(method, result, callId) {
	return {
		ok: true,
		status: 200,
		json: vi.fn().mockResolvedValue({ methodResponses: [[method, result, callId]] }),
	};
}

function errorResponse(error, callId) {
	return response('error', error, callId);
}

function requestBody(fetchMock, index = -1) {
	return JSON.parse(fetchMock.mock.calls.at(index)[1].body);
}

function queueDomain(fetchMock, { ids = [DOMAIN.id], list = [DOMAIN] } = {}) {
	fetchMock
		.mockResolvedValueOnce(response('x:Domain/query', { ids }, 'c1'))
		.mockResolvedValueOnce(response('x:Domain/get', { list, notFound: [] }, 'c2'));
}

function queueAccountLookup(fetchMock, { ids = [ACCOUNT.id], list = [ACCOUNT], startCall = 3 } = {}) {
	fetchMock
		.mockResolvedValueOnce(response('x:Account/query', { ids }, `c${startCall}`));
	if (ids.length > 0) {
		fetchMock.mockResolvedValueOnce(response(
			'x:Account/get',
			{ list, notFound: [] },
			`c${startCall + 1}`,
		));
	}
}

function makeClient(fetchMock, options = {}) {
	return new StalwartPrincipalClient({
		baseUrl: 'http://stalwart:8080',
		apiToken: 'test-api-token',
		fetch: fetchMock,
		randomBytes: (length) => Buffer.alloc(length, 7),
		...options,
	});
}

describe('principal input and credential helpers', () => {
	it('normalizes mailbox addresses and rejects ambiguous input', () => {
		expect(normalizeMailbox('  Alice@CharcoalGo.COM ')).toEqual({
			email: 'alice@charcoalgo.com',
			localPart: 'alice',
			domain: 'charcoalgo.com',
		});
		expect(() => normalizeMailbox('alice@@charcoalgo.com')).toThrow(TypeError);
		expect(() => normalizeMailbox('alice@localhost')).toThrow(TypeError);
	});

	it('normalizes valid domains and rejects malformed labels', () => {
		expect(normalizeDomain(' CharcoalGo.COM ')).toBe('charcoalgo.com');
		for (const value of ['localhost', '-bad.example', 'bad-.example', 'bad..example', 'bad_domain.com']) {
			expect(() => normalizeDomain(value)).toThrow(TypeError);
		}
	});

	it('generates at least 20 characters exclusively from CSPRNG bytes', () => {
		const randomBytes = vi.fn((length) => Buffer.from(
			Array.from({ length }, (_, index) => index),
		));
		const password = generatePassword(MIN_PASSWORD_LENGTH, randomBytes);

		expect(password).toHaveLength(20);
		expect(password).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(randomBytes).toHaveBeenCalledWith(20);
		expect(() => generatePassword(19, randomBytes)).toThrow(RangeError);
	});
});

describe('StalwartPrincipalClient lookup and ensure', () => {
	it('reads every account query page and returns only snapshot whitelist fields', async () => {
		const secondAccount = {
			...ACCOUNT,
			id: 'account-d',
			name: 'bob',
			emailAddress: undefined,
		};
		const fetchMock = vi.fn();
		queueDomain(fetchMock);
		fetchMock
			.mockResolvedValueOnce(response('x:Account/query', {
				ids: [ACCOUNT.id], position: 0, total: 2, queryState: 'state-1',
			}, 'c3'))
			.mockResolvedValueOnce(response('x:Account/get', {
				list: [ACCOUNT], notFound: [],
			}, 'c4'))
			.mockResolvedValueOnce(response('x:Account/query', {
				ids: [secondAccount.id], position: 1, total: 2, queryState: 'state-1',
			}, 'c5'))
			.mockResolvedValueOnce(response('x:Account/get', {
				list: [secondAccount], notFound: [],
			}, 'c6'));

		const result = await makeClient(fetchMock).listDomainPrincipals('CHARCOALGO.COM', { pageSize: 1 });
		expect(result).toEqual([
			{ principalId: ACCOUNT.id, email: 'alice@charcoalgo.com' },
			{ principalId: secondAccount.id, email: 'bob@charcoalgo.com' },
		]);
		expect(Object.keys(result[0])).toEqual(['principalId', 'email']);
		expect(requestBody(fetchMock, 2).methodCalls[0][1]).toEqual({
			filter: { '@type': 'User', domainId: DOMAIN.id },
			position: 0,
			limit: 1,
			calculateTotal: true,
		});
		expect(requestBody(fetchMock, 4).methodCalls[0][1].position).toBe(1);
		expect(requestBody(fetchMock, 3).methodCalls[0][1].properties).toEqual([
			'id', '@type', 'name', 'domainId', 'emailAddress',
		]);
	});

	it('fails closed when paginated account results are incomplete or change total', async () => {
		const incompleteFetch = vi.fn();
		queueDomain(incompleteFetch);
		incompleteFetch.mockResolvedValueOnce(response('x:Account/query', {
			ids: [], position: 0, total: 1, queryState: 'state-1',
		}, 'c3'));
		await expect(makeClient(incompleteFetch).listDomainPrincipals(DOMAIN.name, { pageSize: 1 }))
			.rejects.toMatchObject({ code: 'JMAP_PROTOCOL_ERROR' });

		const changingFetch = vi.fn();
		queueDomain(changingFetch);
		changingFetch
			.mockResolvedValueOnce(response('x:Account/query', {
				ids: [ACCOUNT.id], position: 0, total: 2, queryState: 'state-1',
			}, 'c3'))
			.mockResolvedValueOnce(response('x:Account/get', { list: [ACCOUNT] }, 'c4'))
			.mockResolvedValueOnce(response('x:Account/query', {
				ids: ['account-d'], position: 1, total: 3, queryState: 'state-2',
			}, 'c5'));
		await expect(makeClient(changingFetch).listDomainPrincipals(DOMAIN.name, { pageSize: 1 }))
			.rejects.toMatchObject({ code: 'PRINCIPAL_SNAPSHOT_CHANGED', statusCode: 409 });
	});

	it('returns an empty snapshot without issuing Account/get', async () => {
		const fetchMock = vi.fn();
		queueDomain(fetchMock);
		fetchMock.mockResolvedValueOnce(response('x:Account/query', {
			ids: [], position: 0, total: 0, queryState: 'empty-state',
		}, 'c3'));

		await expect(makeClient(fetchMock).listDomainPrincipals(DOMAIN.name)).resolves.toEqual([]);
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it('supports the Bridge constructor and object-shaped ensure contract', async () => {
		const fetchMock = vi.fn();
		queueDomain(fetchMock);
		queueAccountLookup(fetchMock);
		const client = new PrincipalClient({
			baseUrl: 'http://stalwart:8080',
			token: 'test-api-token',
			fetch: fetchMock,
		});

		await expect(client.ensure({
			email: ACCOUNT.emailAddress,
			idempotencyKey: 'provisioning-job-1',
		})).resolves.toMatchObject({ principalId: ACCOUNT.id, created: false });
	});

	it('uses exact Domain query/get and ignores a broad non-matching result', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(response('x:Domain/query', { ids: ['wrong', DOMAIN.id] }, 'c1'))
			.mockResolvedValueOnce(response('x:Domain/get', {
				list: [{ id: 'wrong', name: 'other.example', isEnabled: true }, DOMAIN],
				notFound: [],
			}, 'c2'));
		const client = makeClient(fetchMock);

		await expect(client.findDomain('CharcoalGo.com')).resolves.toEqual(DOMAIN);
		expect(requestBody(fetchMock, 0).methodCalls[0][1]).toEqual({
			filter: { name: 'charcoalgo.com' },
		});
	});

	it('queries and gets an account by exact normalized local part and domain id', async () => {
		const fetchMock = vi.fn();
		queueDomain(fetchMock);
		queueAccountLookup(fetchMock);
		const client = makeClient(fetchMock);

		await expect(client.findAccount(' Alice@CHARCOALGO.com ')).resolves.toEqual(ACCOUNT);
		expect(requestBody(fetchMock, 2).methodCalls[0][1]).toEqual({
			filter: { '@type': 'User', name: 'alice', domainId: DOMAIN.id },
		});
		expect(requestBody(fetchMock, 3).methodCalls[0][0]).toBe('x:Account/get');
	});

	it('returns an existing account without generating or returning a password', async () => {
		const fetchMock = vi.fn();
		queueDomain(fetchMock);
		queueAccountLookup(fetchMock);
		const randomBytes = vi.fn();
		const client = makeClient(fetchMock, { randomBytes });

		await expect(client.ensure('alice@charcoalgo.com')).resolves.toEqual({
			created: false,
			principalId: ACCOUNT.id,
			email: ACCOUNT.emailAddress,
			password: null,
			credentialState: 'EXISTING',
		});
		expect(randomBytes).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});

	it('creates a missing account with an explicit User contract and one-time password', async () => {
		const fetchMock = vi.fn();
		queueDomain(fetchMock);
		queueAccountLookup(fetchMock, { ids: [] });
		fetchMock.mockResolvedValueOnce(response('x:Account/set', {
			created: { principal: { id: ACCOUNT.id } },
			notCreated: {},
		}, 'c4'));
		const client = makeClient(fetchMock);

		const result = await client.ensure('ALICE@charcoalgo.com');
		expect(result).toMatchObject({
			created: true,
			principalId: ACCOUNT.id,
			email: ACCOUNT.emailAddress,
			credentialState: 'ISSUED',
		});
		expect(result.password).toHaveLength(24);

		const create = requestBody(fetchMock).methodCalls[0][1].create.principal;
		expect(create).toMatchObject({
			'@type': 'User',
			name: 'alice',
			domainId: DOMAIN.id,
			roles: { '@type': 'User' },
			permissions: { '@type': 'Inherit' },
			encryptionAtRest: { '@type': 'Disabled' },
		});
		expect(create.credentials[0]).toEqual({ '@type': 'Password', secret: result.password });
	});

	it('reconciles a concurrent primary-key conflict without exposing an unknown password', async () => {
		const fetchMock = vi.fn();
		queueDomain(fetchMock);
		queueAccountLookup(fetchMock, { ids: [] });
		fetchMock.mockResolvedValueOnce(response('x:Account/set', {
			created: {},
			notCreated: { principal: { type: 'primaryKeyViolation', existingId: ACCOUNT.id } },
		}, 'c4'));
		queueAccountLookup(fetchMock, { startCall: 5 });
		const client = makeClient(fetchMock);

		await expect(client.ensure(ACCOUNT.emailAddress)).resolves.toEqual({
			created: false,
			principalId: ACCOUNT.id,
			email: ACCOUNT.emailAddress,
			password: null,
			credentialState: 'UNKNOWN',
		});
	});

	it('fails safely when the domain is absent or disabled', async () => {
		const missingFetch = vi.fn()
			.mockResolvedValueOnce(response('x:Domain/query', { ids: [] }, 'c1'));
		await expect(makeClient(missingFetch).ensure(ACCOUNT.emailAddress))
			.rejects.toMatchObject({ code: 'DOMAIN_NOT_MANAGED', statusCode: 409 });

		const disabledFetch = vi.fn();
		queueDomain(disabledFetch, { list: [{ ...DOMAIN, isEnabled: false }] });
		await expect(makeClient(disabledFetch).ensure(ACCOUNT.emailAddress))
			.rejects.toMatchObject({ code: 'DOMAIN_NOT_MANAGED' });
	});
});

describe('StalwartPrincipalClient lifecycle', () => {
	it('rotates only the discovered primary password credential', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(response('x:Account/get', { list: [ACCOUNT], notFound: [] }, 'c1'))
			.mockResolvedValueOnce(response('x:Account/set', { updated: { [ACCOUNT.id]: null } }, 'c2'));
		const client = makeClient(fetchMock);

		const result = await client.rotatePassword(ACCOUNT.id);
		const update = requestBody(fetchMock).methodCalls[0][1].update[ACCOUNT.id];
		expect(Object.keys(update)).toEqual(['credentials/0/secret']);
		expect(update['credentials/0/secret']).toBe(result.password);
		expect(JSON.stringify(update)).not.toContain('AppPassword');
	});

	it('suspends an inherited account without deleting credentials', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(response('x:Account/get', { list: [ACCOUNT], notFound: [] }, 'c1'))
			.mockResolvedValueOnce(response('x:Account/set', { updated: { [ACCOUNT.id]: null } }, 'c2'));
		const client = makeClient(fetchMock);

		await expect(client.suspend(ACCOUNT.id)).resolves.toEqual({
			principalId: ACCOUNT.id, suspended: true, changed: true,
		});
		const patch = requestBody(fetchMock).methodCalls[0][1].update[ACCOUNT.id];
		expect(patch).toEqual({
			permissions: {
				'@type': 'Merge',
				enabledPermissions: {},
				disabledPermissions: { authenticate: true },
			},
		});
	});

	it('preserves unrelated Merge permissions through suspend and resume', () => {
		const original = {
			'@type': 'Merge',
			enabledPermissions: { imapAuthenticate: true, customPermission: true },
			disabledPermissions: { pop3Authenticate: true },
		};
		const suspended = suspendedPermissions(original);
		expect(suspended).toEqual({
			'@type': 'Merge',
			enabledPermissions: { imapAuthenticate: true, customPermission: true },
			disabledPermissions: { pop3Authenticate: true, authenticate: true },
		});
		expect(resumedPermissions(suspended)).toEqual(original);
		expect(original.disabledPermissions).not.toHaveProperty('authenticate');
	});

	it('resumes Replace permissions by restoring authenticate and retaining all custom entries', async () => {
		const suspendedAccount = {
			...ACCOUNT,
			permissions: {
				'@type': 'Replace',
				enabledPermissions: { imapAuthenticate: true },
				disabledPermissions: { authenticate: true, pop3Authenticate: true },
			},
		};
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(response('x:Account/get', { list: [suspendedAccount] }, 'c1'))
			.mockResolvedValueOnce(response('x:Account/set', { updated: { [ACCOUNT.id]: null } }, 'c2'));

		await makeClient(fetchMock).resume(ACCOUNT.id);
		const permissions = requestBody(fetchMock).methodCalls[0][1].update[ACCOUNT.id].permissions;
		expect(permissions).toEqual({
			'@type': 'Replace',
			enabledPermissions: { imapAuthenticate: true, authenticate: true },
			disabledPermissions: { pop3Authenticate: true },
		});
	});

	it('avoids a write when the requested suspension state already matches', async () => {
		const suspended = {
			...ACCOUNT,
			permissions: {
				'@type': 'Merge',
				enabledPermissions: {},
				disabledPermissions: { authenticate: true },
			},
		};
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(response('x:Account/get', { list: [suspended] }, 'c1'));

		await expect(makeClient(fetchMock).suspend(ACCOUNT.id)).resolves.toMatchObject({ changed: false });
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it('deletes once and treats a missing account as an idempotent success', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(response('x:Account/get', { list: [ACCOUNT] }, 'c1'))
			.mockResolvedValueOnce(response('x:Account/set', { destroyed: [ACCOUNT.id] }, 'c2'));
		await expect(makeClient(fetchMock).delete(ACCOUNT.id)).resolves.toEqual({
			principalId: ACCOUNT.id, deleted: true, alreadyDeleted: false,
		});

		const missingFetch = vi.fn()
			.mockResolvedValueOnce(response('x:Account/get', { list: [], notFound: [ACCOUNT.id] }, 'c1'));
		await expect(makeClient(missingFetch).delete(ACCOUNT.id)).resolves.toEqual({
			principalId: ACCOUNT.id, deleted: true, alreadyDeleted: true,
		});
		expect(missingFetch).toHaveBeenCalledOnce();
	});
});

describe('Stalwart response validation', () => {
	it('performs a side-effect-free Core/echo readiness check', async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(response(
			'Core/echo',
			{ mailBridge: 'ready' },
			'c1',
		));
		await expect(makeClient(fetchMock).ready()).resolves.toBe(true);
		expect(requestBody(fetchMock).methodCalls[0]).toEqual([
			'Core/echo', { mailBridge: 'ready' }, 'c1',
		]);
	});

	it('validates HTTP failures without exposing the API token', async () => {
		const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 });
		const client = makeClient(fetchMock);
		const error = await client.getAccount(ACCOUNT.id).catch((caught) => caught);

		expect(error).toMatchObject({ code: 'STALWART_HTTP_ERROR', statusCode: 401 });
		expect(JSON.stringify(error)).not.toContain('test-api-token');
	});

	it('rejects JMAP method errors and malformed methodResponses', async () => {
		const methodFetch = vi.fn().mockResolvedValue(errorResponse(
			{ type: 'forbidden', description: 'permission denied' },
			'c1',
		));
		await expect(makeClient(methodFetch).getAccount(ACCOUNT.id))
			.rejects.toMatchObject({ code: 'JMAP_METHOD_ERROR' });

		const malformedFetch = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: vi.fn().mockResolvedValue({}),
		});
		await expect(makeClient(malformedFetch).getAccount(ACCOUNT.id))
			.rejects.toMatchObject({ code: 'JMAP_PROTOCOL_ERROR' });
	});

	it('surfaces notCreated, notUpdated and notDestroyed errors', async () => {
		const createFetch = vi.fn();
		queueDomain(createFetch);
		queueAccountLookup(createFetch, { ids: [] });
		createFetch.mockResolvedValueOnce(response('x:Account/set', {
			notCreated: { principal: { type: 'invalidProperties', properties: ['credentials'] } },
		}, 'c4'));
		await expect(makeClient(createFetch).ensure(ACCOUNT.emailAddress))
			.rejects.toMatchObject({ code: 'ACCOUNT_CREATE_FAILED' });

		const updateFetch = vi.fn()
			.mockResolvedValueOnce(response('x:Account/get', { list: [ACCOUNT] }, 'c1'))
			.mockResolvedValueOnce(response('x:Account/set', {
				notUpdated: { [ACCOUNT.id]: { type: 'forbidden' } },
			}, 'c2'));
		await expect(makeClient(updateFetch).suspend(ACCOUNT.id))
			.rejects.toMatchObject({ code: 'ACCOUNT_SUSPEND_FAILED' });

		const deleteFetch = vi.fn()
			.mockResolvedValueOnce(response('x:Account/get', { list: [ACCOUNT] }, 'c1'))
			.mockResolvedValueOnce(response('x:Account/set', {
				notDestroyed: { [ACCOUNT.id]: { type: 'objectIsLinked' } },
			}, 'c2'));
		await expect(makeClient(deleteFetch).delete(ACCOUNT.id))
			.rejects.toMatchObject({ code: 'ACCOUNT_DELETE_FAILED' });
	});

	it('uses the v0.16 /jmap/ endpoint and Bearer authentication', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(response('x:Account/get', { list: [ACCOUNT] }, 'c1'));
		await makeClient(fetchMock).getAccount(ACCOUNT.id);

		expect(fetchMock).toHaveBeenCalledWith(
			'http://stalwart:8080/jmap/',
			expect.objectContaining({
				method: 'POST',
				headers: expect.objectContaining({
					Authorization: 'Bearer test-api-token',
					'Content-Type': 'application/json',
				}),
			}),
		);
	});
});

it('exports typed errors for callers to map to Bridge responses', () => {
	const error = new PrincipalClientError('ACCOUNT_NOT_FOUND', 'missing', { statusCode: 404 });
	expect(error).toMatchObject({
		name: 'PrincipalClientError', code: 'ACCOUNT_NOT_FOUND', statusCode: 404,
	});
});
