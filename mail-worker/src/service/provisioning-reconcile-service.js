import { requestProvisioning } from './account-provisioning-service';

const ACTIONABLE_ACTUAL_STATES = new Set(['UNMANAGED', 'FAILED_MANUAL']);

function normalizeDomain(domain) {
	const value = String(domain || '').trim().toLowerCase().replace(/\.$/, '');
	if (!value || value.includes('@') || !/^[a-z0-9.-]+$/.test(value)) {
		throw new TypeError('domain must be a valid ASCII mail domain');
	}
	return value;
}

function normalizeEmail(email) {
	return String(email || '').trim().toLowerCase();
}

function emailDomain(email) {
	const normalized = normalizeEmail(email);
	const separator = normalized.lastIndexOf('@');
	return separator > 0 ? normalized.slice(separator + 1) : '';
}

function normalizePositiveInteger(value, name) {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new TypeError(`${name} must be a positive integer`);
	}
	return parsed;
}

async function all(db, sql, ...bindings) {
	const result = await db.prepare(sql).bind(...bindings).all();
	return result?.results || [];
}

function normalizeObservedPrincipals(principals, domain) {
	if (principals === undefined || principals === null) return null;
	if (!Array.isArray(principals)) throw new TypeError('observedPrincipals must be an array');

	return principals
		.map((principal) => ({
			principalId: String(principal?.principalId || principal?.id || '').trim(),
			email: normalizeEmail(principal?.email || principal?.name),
		}))
		.filter(({ principalId, email }) => principalId && email && emailDomain(email) === domain);
}

function publicLink(row) {
	if (row.link_account_id === null || row.link_account_id === undefined) return null;
	return {
		principalId: row.stalwart_principal_id || null,
		desiredState: row.desired_state,
		actualState: row.actual_state,
		generation: Number(row.generation),
	};
}

function makeAccountItem(row, category, reason, action = null) {
	return {
		category,
		accountId: Number(row.account_id),
		userId: Number(row.user_id),
		email: normalizeEmail(row.email),
		action,
		reason,
		link: publicLink(row),
	};
}

function summarize(items) {
	return items.reduce((summary, item) => {
		summary.total += 1;
		summary[item.category] += 1;
		if (item.action) summary.actionable += 1;
		return summary;
	}, {
		total: 0,
		missing: 0,
		active: 0,
		orphan: 0,
		conflict: 0,
		deleted: 0,
		actionable: 0,
	});
}

/**
 * Build a read-only reconciliation plan. D1 accounts are authoritative;
 * observedPrincipals is an optional, password-free snapshot supplied by Bridge.
 */
export async function planProvisioningReconcile(db, { domain, observedPrincipals } = {}) {
	const normalizedDomain = normalizeDomain(domain);
	const accounts = await all(db, `
		SELECT a.account_id, a.user_id, a.email, a.is_del,
			p.account_id AS link_account_id, p.stalwart_principal_id,
			p.desired_state, p.actual_state, p.generation
		FROM account a
		LEFT JOIN mail_principal_link p ON p.account_id = a.account_id
		WHERE lower(substr(trim(a.email), instr(trim(a.email), '@') + 1)) = ?
		ORDER BY lower(trim(a.email)), a.account_id
	`, normalizedDomain);
	const observed = normalizeObservedPrincipals(observedPrincipals, normalizedDomain);
	const observedByEmail = new Map();
	const observedById = new Map();
	for (const principal of observed || []) {
		const matches = observedByEmail.get(principal.email) || [];
		matches.push(principal);
		observedByEmail.set(principal.email, matches);
		observedById.set(principal.principalId, principal);
	}

	const activeEmails = new Set(
		accounts.filter((row) => Number(row.is_del) === 0).map((row) => normalizeEmail(row.email)),
	);
	const items = [];
	for (const row of accounts) {
		const email = normalizeEmail(row.email);
		const matches = observed !== null
			? (observedByEmail.get(email) || [])
			: null;
		if (Number(row.is_del) !== 0) {
			items.push(makeAccountItem(row, 'deleted', 'Cloud Mail account is soft-deleted; apply skips it'));
			continue;
		}

		const hasLink = row.link_account_id !== null && row.link_account_id !== undefined;
		const hasPrincipalId = Boolean(row.stalwart_principal_id);
		const stateIsActive = row.desired_state === 'ACTIVE' && row.actual_state === 'ACTIVE';
		const observedMatchesLink = observed === null
			|| (matches.length === 1 && matches[0].principalId === row.stalwart_principal_id);

		if (hasLink && hasPrincipalId && stateIsActive && observedMatchesLink) {
			items.push(makeAccountItem(row, 'active', 'Cloud Mail and Stalwart principal state agree'));
			continue;
		}

		const action = !hasLink
			? 'CREATE'
			: ACTIONABLE_ACTUAL_STATES.has(row.actual_state) && !hasPrincipalId
				? (row.desired_state === 'PENDING' ? 'CREATE' : 'RECONCILE')
				: null;
		const externalConflict = observed !== null && (
			matches.length > 1
			|| (matches.length === 1 && hasPrincipalId && matches[0].principalId !== row.stalwart_principal_id)
			|| (matches.length === 1 && !hasLink)
			|| (hasPrincipalId && observedById.has(row.stalwart_principal_id)
				&& observedById.get(row.stalwart_principal_id).email !== email)
		);
		if (externalConflict || (!action && (hasPrincipalId || !ACTIONABLE_ACTUAL_STATES.has(row.actual_state)))) {
			items.push(makeAccountItem(row, 'conflict', 'State mismatch requires manual review'));
			continue;
		}

		items.push(makeAccountItem(
			row,
			'missing',
			hasLink ? 'Principal link is not provisioned' : 'Principal link is missing',
			action,
		));
	}

	if (observed !== null) {
		for (const principal of observed) {
			if (!activeEmails.has(principal.email)) {
				items.push({
					category: 'orphan',
					accountId: null,
					userId: null,
					email: principal.email,
					action: null,
					reason: 'Stalwart principal has no active Cloud Mail account',
					link: { principalId: principal.principalId },
				});
			}
		}
	}

	items.sort((left, right) => (
		left.email.localeCompare(right.email) || String(left.category).localeCompare(String(right.category))
	));
	return {
		domain: normalizedDomain,
		mode: 'dry-run',
		summary: summarize(items),
		items,
	};
}

/**
 * Explicitly enqueue only safe missing-principal work. Conflicts, orphans and
 * deleted accounts remain report-only. Repeated calls reuse deterministic jobs.
 */
export async function applyProvisioningReconcile(db, {
	domain,
	observedPrincipals,
	batchSize = 1,
	request = requestProvisioning,
} = {}) {
	const normalizedBatchSize = normalizePositiveInteger(batchSize, 'batchSize');
	const plan = await planProvisioningReconcile(db, { domain, observedPrincipals });
	const selected = plan.items.filter((item) => item.category === 'missing' && item.action)
		.slice(0, normalizedBatchSize);
	const applied = [];
	for (const item of selected) {
		const generation = item.link?.generation || 1;
		const job = await request(db, {
			accountId: item.accountId,
			action: item.action,
			generation,
		});
		applied.push({
			accountId: item.accountId,
			email: item.email,
			action: item.action,
			generation,
			jobId: job.jobId,
			idempotencyKey: job.idempotencyKey,
			status: job.status,
		});
	}

	return {
		...plan,
		mode: 'apply',
		batchSize: normalizedBatchSize,
		applied,
	};
}

export default {
	planProvisioningReconcile,
	applyProvisioningReconcile,
};
