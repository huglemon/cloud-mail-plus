import { createHash } from 'node:crypto';

export function operationFingerprint(value) {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function runIdempotentOperation({
	ledger,
	key,
	fingerprint,
	operation,
	reconcile,
	redactResult = (result) => result,
	uncertainResult,
}) {
	const state = ledger.begin(key, fingerprint);
	if (!state.fresh) {
		if (state.status === 'DONE') return { duplicate: true, ...state.result };
		if (state.status === 'UNCERTAIN') {
			if (!reconcile) return { duplicate: true, ...uncertainResult };
			const reconciled = await reconcile();
			const safe = redactResult(reconciled, true);
			ledger.markDone(key, safe);
			return { duplicate: true, ...safe };
		}
		const error = new Error('Operation is already processing');
		error.code = 'OPERATION_IN_PROGRESS';
		error.statusCode = 409;
		throw error;
	}

	try {
		const result = await operation();
		ledger.markDone(key, redactResult(result, false));
		return { duplicate: false, ...result };
	} catch (error) {
		if (isAmbiguous(error)) ledger.markUncertain(key);
		else ledger.releaseForRetry(key);
		throw error;
	}
}

function isAmbiguous(error) {
	return error?.code === 'STALWART_NETWORK_ERROR'
		|| error?.code === 'STALWART_INVALID_JSON'
		|| (error?.code === 'STALWART_HTTP_ERROR' && Number(error.statusCode) >= 500);
}

export default runIdempotentOperation;
