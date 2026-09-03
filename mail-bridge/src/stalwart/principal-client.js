import { randomBytes } from 'node:crypto';

const CORE_CAPABILITY = 'urn:ietf:params:jmap:core';
const STALWART_CAPABILITY = 'urn:stalwart:jmap';
const PASSWORD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const MIN_PASSWORD_LENGTH = 20;
const PRINCIPAL_SNAPSHOT_PAGE_SIZE = 100;

export class PrincipalClientError extends Error {
	constructor(code, message, { statusCode = 502, cause, details } = {}) {
		super(message, cause ? { cause } : undefined);
		this.name = 'PrincipalClientError';
		this.code = code;
		this.statusCode = statusCode;
		if (details !== undefined) this.details = details;
	}
}

export function normalizeMailbox(value) {
	if (typeof value !== 'string') throw new TypeError('email must be a string');
	const email = value.trim().toLowerCase();
	const separator = email.lastIndexOf('@');
	if (
		separator <= 0
		|| separator === email.length - 1
		|| email.indexOf('@') !== separator
		|| /\s/.test(email)
	) {
		throw new TypeError('email must contain one non-empty local part and domain');
	}

	const localPart = email.slice(0, separator);
	const domain = email.slice(separator + 1);
	if (localPart.length > 64 || domain.length > 253 || !domain.includes('.')) {
		throw new TypeError('email is not a valid mailbox address');
	}

	return Object.freeze({ email, localPart, domain });
}

export function generatePassword(length = 24, randomBytesImpl = randomBytes) {
	if (!Number.isInteger(length) || length < MIN_PASSWORD_LENGTH) {
		throw new RangeError(`password length must be at least ${MIN_PASSWORD_LENGTH}`);
	}
	if (typeof randomBytesImpl !== 'function') throw new TypeError('randomBytes must be a function');

	const entropy = randomBytesImpl(length);
	if (!Buffer.isBuffer(entropy) && !(entropy instanceof Uint8Array)) {
		throw new TypeError('randomBytes must return bytes');
	}
	if (entropy.length < length) throw new RangeError('randomBytes returned too few bytes');

	let password = '';
	for (let index = 0; index < length; index += 1) {
		password += PASSWORD_ALPHABET[entropy[index] & 63];
	}
	return password;
}

export class StalwartPrincipalClient {
	#apiUrl;
	#token;
	#fetch;
	#randomBytes;
	#passwordLength;
	#callSequence = 0;

	constructor(options = {}) {
		const {
			baseUrl,
			apiToken = options.token,
			fetch: fetchImpl = globalThis.fetch,
			randomBytes: randomBytesImpl = randomBytes,
			passwordLength = 24,
			requestTimeoutMs = 15_000,
		} = options;
		if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
			throw new TypeError('baseUrl is required');
		}
		const parsedUrl = new URL(baseUrl);
		if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
			throw new TypeError('baseUrl must use http or https');
		}
		if (typeof apiToken !== 'string' || apiToken.trim() === '') {
			throw new TypeError('apiToken is required');
		}
		if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
		if (!Number.isInteger(passwordLength) || passwordLength < MIN_PASSWORD_LENGTH) {
			throw new RangeError(`passwordLength must be at least ${MIN_PASSWORD_LENGTH}`);
		}
		if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
			throw new RangeError('requestTimeoutMs must be a positive integer');
		}

		this.#apiUrl = new URL('jmap/', ensureTrailingSlash(parsedUrl)).toString();
		this.#token = apiToken.trim();
		this.#fetch = fetchImpl;
		this.#randomBytes = randomBytesImpl;
		this.#passwordLength = passwordLength;
		this.requestTimeoutMs = requestTimeoutMs;
	}

	async ready() {
		await this.#call('Core/echo', { mailBridge: 'ready' });
		return true;
	}

	async findDomain(domainName) {
		const name = normalizeDomain(domainName);
		const ids = await this.#query('x:Domain/query', { filter: { name } });
		if (ids.length === 0) return null;

		const domains = await this.#get('x:Domain/get', ids, ['id', 'name', 'isEnabled', 'directoryId']);
		const exact = domains.filter((domain) => domain.name?.toLowerCase() === name);
		if (exact.length > 1) {
			throw new PrincipalClientError(
				'DOMAIN_AMBIGUOUS',
				`Stalwart returned multiple exact matches for domain ${name}`,
				{ statusCode: 409 },
			);
		}
		return exact[0] ?? null;
	}

	async requireDomain(domainName) {
		const name = normalizeDomain(domainName);
		const domain = await this.findDomain(name);
		if (!domain || domain.isEnabled === false) {
			throw new PrincipalClientError(
				'DOMAIN_NOT_MANAGED',
				`Stalwart domain ${name} is missing or disabled`,
				{ statusCode: 409 },
			);
		}
		return domain;
	}

	async findAccount(emailAddress) {
		const mailbox = normalizeMailbox(emailAddress);
		const domain = await this.requireDomain(mailbox.domain);
		return this.#findAccountInDomain(mailbox, domain);
	}

	async listDomainPrincipals(domainName, { pageSize = PRINCIPAL_SNAPSHOT_PAGE_SIZE } = {}) {
		const name = normalizeDomain(domainName);
		if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1_000) {
			throw new RangeError('pageSize must be an integer between 1 and 1000');
		}
		const domain = await this.requireDomain(name);
		const principals = [];
		const seenIds = new Set();
		let position = 0;
		let expectedTotal = null;
		let expectedQueryState = null;

		do {
			const page = await this.#queryPage('x:Account/query', {
				filter: { '@type': 'User', domainId: domain.id },
				position,
				limit: pageSize,
				calculateTotal: true,
			});
			if (page.position !== position) {
				throw new PrincipalClientError(
					'JMAP_PROTOCOL_ERROR',
					'x:Account/query returned an unexpected page position',
				);
			}
			if (expectedTotal === null) expectedTotal = page.total;
			else if (page.total !== expectedTotal) {
				throw new PrincipalClientError(
					'PRINCIPAL_SNAPSHOT_CHANGED',
					'Stalwart account total changed while reading the snapshot',
					{ statusCode: 409 },
				);
			}
			if (expectedQueryState === null) expectedQueryState = page.queryState;
			else if (page.queryState !== expectedQueryState) {
				throw new PrincipalClientError(
					'PRINCIPAL_SNAPSHOT_CHANGED',
					'Stalwart account query changed while reading the snapshot',
					{ statusCode: 409 },
				);
			}
			if (page.ids.length === 0 && position < expectedTotal) {
				throw new PrincipalClientError(
					'JMAP_PROTOCOL_ERROR',
					'x:Account/query returned an incomplete page',
				);
			}

			for (const id of page.ids) {
				if (seenIds.has(id)) {
					throw new PrincipalClientError(
						'JMAP_PROTOCOL_ERROR',
						'x:Account/query returned a duplicate principal id',
					);
				}
				seenIds.add(id);
			}

			if (page.ids.length > 0) {
				const accounts = await this.#get(
					'x:Account/get',
					page.ids,
					['id', '@type', 'name', 'domainId', 'emailAddress'],
				);
				const accountsById = new Map(accounts.map((account) => [account?.id, account]));
				if (accountsById.size !== page.ids.length
					|| page.ids.some((id) => !accountsById.has(id))) {
					throw new PrincipalClientError(
						'JMAP_PROTOCOL_ERROR',
						'x:Account/get omitted a queried principal',
					);
				}
				for (const id of page.ids) {
					principals.push(snapshotPrincipal(accountsById.get(id), domain, name));
				}
			}

			position += page.ids.length;
			if (position > expectedTotal) {
				throw new PrincipalClientError(
					'JMAP_PROTOCOL_ERROR',
					'x:Account/query returned more ids than its total',
				);
			}
		} while (position < expectedTotal);

		return principals.sort((left, right) => (
			left.email.localeCompare(right.email) || left.principalId.localeCompare(right.principalId)
		));
	}

	async getAccount(principalId, { allowMissing = false } = {}) {
		assertPrincipalId(principalId);
		const { result } = await this.#call('x:Account/get', {
			ids: [principalId],
			properties: accountProperties(),
		});
		const account = asArray(result.list).find((item) => item?.id === principalId) ?? null;
		if (!account && !allowMissing) {
			throw new PrincipalClientError(
				'ACCOUNT_NOT_FOUND',
				`Stalwart account ${principalId} was not found`,
				{ statusCode: 404 },
			);
		}
		return account;
	}

	async ensure(input) {
		const emailAddress = typeof input === 'string' ? input : input?.email;
		const mailbox = normalizeMailbox(emailAddress);
		const domain = await this.requireDomain(mailbox.domain);
		const existing = await this.#findAccountInDomain(mailbox, domain);
		if (existing) return existingEnsureResult(existing);

		const password = generatePassword(this.#passwordLength, this.#randomBytes);
		const creationId = 'principal';
		const { result } = await this.#call('x:Account/set', {
			create: {
				[creationId]: {
					'@type': 'User',
					name: mailbox.localPart,
					domainId: domain.id,
					credentials: {
						0: { '@type': 'Password', secret: password },
					},
					memberGroupIds: {},
					roles: { '@type': 'User' },
					permissions: { '@type': 'Inherit' },
					quotas: {},
					aliases: {},
					locale: 'en-US',
					encryptionAtRest: { '@type': 'Disabled' },
				},
			},
		});

		const created = result.created?.[creationId];
		if (created?.id) {
			return {
				created: true,
				principalId: created.id,
				email: mailbox.email,
				password,
				credentialState: 'ISSUED',
			};
		}

		const createError = result.notCreated?.[creationId];
		if (isConflict(createError)) {
			const reconciled = await this.#findAccountInDomain(mailbox, domain);
			if (reconciled) {
				return {
					...existingEnsureResult(reconciled),
					credentialState: 'UNKNOWN',
				};
			}
		}
		throwSetError('ACCOUNT_CREATE_FAILED', 'Stalwart did not create the account', createError);
	}

	async rotatePassword(principalId) {
		const account = await this.getAccount(principalId);
		const credentialKey = passwordCredentialKey(account.credentials);
		if (credentialKey === null) {
			throw new PrincipalClientError(
				'PASSWORD_CREDENTIAL_NOT_FOUND',
				`Stalwart account ${principalId} has no primary password`,
				{ statusCode: 409 },
			);
		}

		const password = generatePassword(this.#passwordLength, this.#randomBytes);
		await this.#updateAccount(principalId, {
			[`credentials/${escapeJsonPointer(credentialKey)}/secret`]: password,
		}, 'PASSWORD_ROTATE_FAILED');
		return { principalId, password, credentialState: 'ISSUED' };
	}

	async suspend(principalId) {
		const account = await this.getAccount(principalId);
		const permissions = suspendedPermissions(account.permissions);
		if (sameJson(permissions, account.permissions)) {
			return { principalId, suspended: true, changed: false };
		}
		await this.#updateAccount(principalId, { permissions }, 'ACCOUNT_SUSPEND_FAILED');
		return { principalId, suspended: true, changed: true };
	}

	async resume(principalId) {
		const account = await this.getAccount(principalId);
		const permissions = resumedPermissions(account.permissions);
		if (sameJson(permissions, account.permissions)) {
			return { principalId, suspended: false, changed: false };
		}
		await this.#updateAccount(principalId, { permissions }, 'ACCOUNT_RESUME_FAILED');
		return { principalId, suspended: false, changed: true };
	}

	async delete(principalId) {
		assertPrincipalId(principalId);
		const account = await this.getAccount(principalId, { allowMissing: true });
		if (!account) return { principalId, deleted: true, alreadyDeleted: true };

		const { result } = await this.#call('x:Account/set', { destroy: [principalId] });
		if (asArray(result.destroyed).includes(principalId)) {
			return { principalId, deleted: true, alreadyDeleted: false };
		}

		const deleteError = result.notDestroyed?.[principalId];
		if (deleteError?.type === 'notFound') {
			return { principalId, deleted: true, alreadyDeleted: true };
		}
		throwSetError('ACCOUNT_DELETE_FAILED', 'Stalwart did not delete the account', deleteError);
	}

	async #findAccountInDomain(mailbox, domain) {
		const ids = await this.#query('x:Account/query', {
			filter: {
				'@type': 'User',
				name: mailbox.localPart,
				domainId: domain.id,
			},
		});
		if (ids.length === 0) return null;

		const accounts = await this.#get('x:Account/get', ids, accountProperties());
		const exact = accounts.filter((account) => (
			account?.['@type'] === 'User'
			&& account.name?.toLowerCase() === mailbox.localPart
			&& account.domainId === domain.id
			&& (!account.emailAddress || account.emailAddress.toLowerCase() === mailbox.email)
		));
		if (exact.length > 1) {
			throw new PrincipalClientError(
				'ACCOUNT_AMBIGUOUS',
				`Stalwart returned multiple exact matches for ${mailbox.email}`,
				{ statusCode: 409 },
			);
		}
		return exact[0] ?? null;
	}

	async #query(methodName, arguments_) {
		const { result } = await this.#call(methodName, arguments_);
		if (!Array.isArray(result.ids) || result.ids.some((id) => typeof id !== 'string')) {
			throw new PrincipalClientError('JMAP_PROTOCOL_ERROR', `${methodName} returned invalid ids`);
		}
		return result.ids;
	}

	async #queryPage(methodName, arguments_) {
		const { result } = await this.#call(methodName, arguments_);
		if (!Array.isArray(result.ids) || result.ids.some((id) => typeof id !== 'string' || !id)) {
			throw new PrincipalClientError('JMAP_PROTOCOL_ERROR', `${methodName} returned invalid ids`);
		}
		if (!Number.isInteger(result.position) || result.position < 0) {
			throw new PrincipalClientError('JMAP_PROTOCOL_ERROR', `${methodName} returned an invalid position`);
		}
		if (!Number.isInteger(result.total) || result.total < 0) {
			throw new PrincipalClientError('JMAP_PROTOCOL_ERROR', `${methodName} returned an invalid total`);
		}
		if (typeof result.queryState !== 'string' || !result.queryState) {
			throw new PrincipalClientError('JMAP_PROTOCOL_ERROR', `${methodName} returned an invalid queryState`);
		}
		return {
			ids: result.ids,
			position: result.position,
			total: result.total,
			queryState: result.queryState,
		};
	}

	async #get(methodName, ids, properties) {
		const { result } = await this.#call(methodName, { ids, properties });
		if (!Array.isArray(result.list)) {
			throw new PrincipalClientError('JMAP_PROTOCOL_ERROR', `${methodName} returned an invalid list`);
		}
		return result.list;
	}

	async #updateAccount(principalId, patch, errorCode) {
		const { result } = await this.#call('x:Account/set', {
			update: { [principalId]: patch },
		});
		if (result.updated && Object.hasOwn(result.updated, principalId)) return;
		throwSetError(errorCode, `Stalwart did not update account ${principalId}`, result.notUpdated?.[principalId]);
	}

	async #call(methodName, arguments_) {
		const callId = `c${++this.#callSequence}`;
		let response;
		try {
			response = await this.#fetch(this.#apiUrl, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${this.#token}`,
					'Content-Type': 'application/json',
					Accept: 'application/json',
				},
				body: JSON.stringify({
					using: [CORE_CAPABILITY, STALWART_CAPABILITY],
					methodCalls: [[methodName, arguments_, callId]],
				}),
				signal: AbortSignal.timeout(this.requestTimeoutMs),
			});
		} catch (cause) {
			throw new PrincipalClientError('STALWART_NETWORK_ERROR', 'Stalwart request failed', { cause });
		}

		if (!response || response.ok !== true) {
			const status = Number.isInteger(response?.status) ? response.status : 502;
			throw new PrincipalClientError(
				'STALWART_HTTP_ERROR',
				`Stalwart returned HTTP ${status}`,
				{ statusCode: status },
			);
		}

		let payload;
		try {
			payload = await response.json();
		} catch (cause) {
			throw new PrincipalClientError('STALWART_INVALID_JSON', 'Stalwart returned invalid JSON', { cause });
		}
		if (!Array.isArray(payload?.methodResponses)) {
			throw new PrincipalClientError('JMAP_PROTOCOL_ERROR', 'Stalwart response has no methodResponses');
		}

		const methodResponse = payload.methodResponses.find((entry) => Array.isArray(entry) && entry[2] === callId);
		if (!methodResponse) {
			throw new PrincipalClientError('JMAP_PROTOCOL_ERROR', `Stalwart omitted response ${callId}`);
		}
		if (methodResponse[0] === 'error') {
			const error = methodResponse[1] ?? {};
			throw new PrincipalClientError(
				'JMAP_METHOD_ERROR',
				`Stalwart rejected ${methodName}: ${safeErrorType(error)}`,
				{ details: publicSetError(error) },
			);
		}
		if (methodResponse[0] !== methodName || !isPlainObject(methodResponse[1])) {
			throw new PrincipalClientError('JMAP_PROTOCOL_ERROR', `Stalwart returned an invalid ${methodName} response`);
		}
		return { result: methodResponse[1], callId };
	}
}

export function normalizeDomain(value) {
	if (typeof value !== 'string') throw new TypeError('domain must be a string');
	const domain = value.trim().toLowerCase();
	const labels = domain.split('.');
	if (
		!domain
		|| domain.length > 253
		|| labels.length < 2
		|| labels.some((label) => (
			label.length > 63
			|| !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
		))
	) {
		throw new TypeError('domain is invalid');
	}
	return domain;
}

function snapshotPrincipal(account, domain, domainName) {
	if (
		!isPlainObject(account)
		|| typeof account.id !== 'string'
		|| !account.id
		|| account['@type'] !== 'User'
		|| account.domainId !== domain.id
		|| typeof account.name !== 'string'
		|| !account.name
	) {
		throw new PrincipalClientError(
			'JMAP_PROTOCOL_ERROR',
			'x:Account/get returned an invalid User principal',
		);
	}
	let mailbox;
	try {
		mailbox = normalizeMailbox(account.emailAddress || `${account.name}@${domainName}`);
	} catch (cause) {
		throw new PrincipalClientError(
			'JMAP_PROTOCOL_ERROR',
			'x:Account/get returned an invalid principal email',
			{ cause },
		);
	}
	if (mailbox.domain !== domainName) {
		throw new PrincipalClientError(
			'JMAP_PROTOCOL_ERROR',
			'x:Account/get returned a principal outside the requested domain',
		);
	}
	return Object.freeze({ principalId: account.id, email: mailbox.email });
}

function ensureTrailingSlash(url) {
	const copy = new URL(url);
	if (!copy.pathname.endsWith('/')) copy.pathname += '/';
	return copy;
}

function assertPrincipalId(value) {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new TypeError('principalId is required');
	}
}

function accountProperties() {
	return [
		'id', '@type', 'name', 'domainId', 'emailAddress', 'credentials', 'roles',
		'permissions', 'quotas', 'aliases', 'description', 'locale', 'timeZone',
		'encryptionAtRest',
	];
}

function existingEnsureResult(account) {
	return {
		created: false,
		principalId: account.id,
		email: account.emailAddress?.toLowerCase() ?? null,
		password: null,
		credentialState: 'EXISTING',
	};
}

function passwordCredentialKey(credentials) {
	if (!isPlainObject(credentials)) return null;
	for (const [key, credential] of Object.entries(credentials)) {
		if (credential?.['@type'] === 'Password') return key;
	}
	return null;
}

function suspendedPermissions(current) {
	const permissions = clonePermissions(current);
	if (permissions['@type'] === 'Inherit') {
		return {
			'@type': 'Merge',
			enabledPermissions: {},
			disabledPermissions: { authenticate: true },
		};
	}
	delete permissions.enabledPermissions.authenticate;
	permissions.disabledPermissions.authenticate = true;
	return permissions;
}

function resumedPermissions(current) {
	const permissions = clonePermissions(current);
	if (permissions['@type'] === 'Inherit') return permissions;

	delete permissions.disabledPermissions.authenticate;
	if (permissions['@type'] === 'Replace') {
		permissions.enabledPermissions.authenticate = true;
		return permissions;
	}
	if (
		permissions['@type'] === 'Merge'
		&& Object.keys(permissions.enabledPermissions).length === 0
		&& Object.keys(permissions.disabledPermissions).length === 0
	) {
		return { '@type': 'Inherit' };
	}
	return permissions;
}

function clonePermissions(value) {
	const type = value?.['@type'] ?? 'Inherit';
	if (!['Inherit', 'Merge', 'Replace'].includes(type)) {
		throw new PrincipalClientError('INVALID_ACCOUNT_PERMISSIONS', `Unsupported permissions type ${type}`);
	}
	if (type === 'Inherit') return { '@type': 'Inherit' };
	return {
		...structuredClone(value),
		'@type': type,
		enabledPermissions: { ...(value.enabledPermissions ?? {}) },
		disabledPermissions: { ...(value.disabledPermissions ?? {}) },
	};
}

function escapeJsonPointer(value) {
	return String(value).replaceAll('~', '~0').replaceAll('/', '~1');
}

function isConflict(error) {
	return ['alreadyExists', 'primaryKeyViolation'].includes(error?.type);
}

function throwSetError(code, message, error) {
	throw new PrincipalClientError(code, `${message}: ${safeErrorType(error)}`, {
		statusCode: error?.type === 'notFound' ? 404 : 502,
		details: publicSetError(error),
	});
}

function safeErrorType(error) {
	return typeof error?.type === 'string' && error.type ? error.type : 'unknownError';
}

function publicSetError(error) {
	if (!isPlainObject(error)) return { type: 'unknownError' };
	const details = { type: safeErrorType(error) };
	if (Array.isArray(error.properties)) details.properties = [...error.properties];
	if (typeof error.existingId === 'string') details.existingId = error.existingId;
	return details;
}

function asArray(value) {
	return Array.isArray(value) ? value : [];
}

function isPlainObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameJson(left, right) {
	return JSON.stringify(left) === JSON.stringify(right);
}

export {
	MIN_PASSWORD_LENGTH,
	passwordCredentialKey,
	resumedPermissions,
	StalwartPrincipalClient as PrincipalClient,
	suspendedPermissions,
};

export default StalwartPrincipalClient;
