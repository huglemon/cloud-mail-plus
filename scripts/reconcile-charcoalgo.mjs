#!/usr/bin/env node

const DEFAULT_ROUTE = '/api/admin/provisioning/reconcile';

function usage() {
	return `Usage:
  node scripts/reconcile-charcoalgo.mjs --domain charcoalgo.com [--dry-run]
  node scripts/reconcile-charcoalgo.mjs --domain charcoalgo.com --apply --batch-size 1

Environment:
  CLOUD_MAIL_BASE_URL    Cloud Mail origin, for example https://mail.example.com
  CLOUD_MAIL_ADMIN_TOKEN  Administrator session token (never printed)

The default mode is dry-run. --apply must be supplied explicitly.`;
}

function parseArgs(argv) {
	const options = { mode: 'dry-run', batchSize: 1 };
	let applyRequested = false;
	let dryRunRequested = false;
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === '--domain') options.domain = argv[++index];
		else if (argument === '--batch-size') options.batchSize = Number(argv[++index]);
		else if (argument === '--apply') {
			applyRequested = true;
			options.mode = 'apply';
		}
		else if (argument === '--dry-run') {
			dryRunRequested = true;
			options.mode = 'dry-run';
		} else if (argument === '--help' || argument === '-h') options.help = true;
		else throw new Error(`Unknown argument: ${argument}`);
	}
	if (applyRequested && dryRunRequested) {
		throw new Error('--apply and --dry-run are mutually exclusive');
	}
	if (options.help) return options;
	if (!options.domain) throw new Error('--domain is required');
	if (!Number.isInteger(options.batchSize) || options.batchSize < 1) {
		throw new Error('--batch-size must be a positive integer');
	}
	return options;
}

function safeResult(payload) {
	const result = payload?.data ?? payload;
	const allowedCategories = new Set(['missing', 'active', 'orphan', 'conflict', 'deleted']);
	return {
		domain: String(result?.domain || ''),
		mode: result?.mode === 'apply' ? 'apply' : 'dry-run',
		summary: result?.summary || {},
		items: Array.isArray(result?.items) ? result.items.map((item) => ({
			category: allowedCategories.has(item?.category) ? item.category : 'conflict',
			accountId: item?.accountId ?? null,
			email: String(item?.email || ''),
			action: item?.action || null,
			reason: String(item?.reason || ''),
		})) : [],
		applied: Array.isArray(result?.applied) ? result.applied.map((item) => ({
			accountId: item?.accountId ?? null,
			email: String(item?.email || ''),
			action: item?.action || null,
			generation: item?.generation ?? null,
			jobId: String(item?.jobId || ''),
			status: String(item?.status || ''),
		})) : [],
	};
}

async function main() {
	let options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(error.message);
		console.error(usage());
		process.exitCode = 2;
		return;
	}
	if (options.help) {
		console.log(usage());
		return;
	}

	const baseUrl = String(process.env.CLOUD_MAIL_BASE_URL || '').replace(/\/$/, '');
	const token = process.env.CLOUD_MAIL_ADMIN_TOKEN;
	if (!baseUrl || !token) {
		console.error('CLOUD_MAIL_BASE_URL and CLOUD_MAIL_ADMIN_TOKEN are required');
		process.exitCode = 2;
		return;
	}

	const url = new URL(`${baseUrl}${DEFAULT_ROUTE}`);
	url.searchParams.set('domain', options.domain);
	const init = {
		method: options.mode === 'apply' ? 'POST' : 'GET',
		headers: {
			Authorization: token,
			Accept: 'application/json',
		},
	};
	if (options.mode === 'apply') {
		init.headers['Content-Type'] = 'application/json';
		init.body = JSON.stringify({
			domain: options.domain,
			apply: true,
			batchSize: options.batchSize,
		});
	}

	const response = await fetch(url, init);
	if (!response.ok) {
		console.error(`Reconcile request failed with HTTP ${response.status}`);
		process.exitCode = 1;
		return;
	}
	const payload = await response.json();
	if (payload?.code && payload.code !== 200) {
		console.error(`Reconcile request failed with application code ${payload.code}`);
		process.exitCode = 1;
		return;
	}
	console.log(JSON.stringify(safeResult(payload), null, 2));
}

await main();
