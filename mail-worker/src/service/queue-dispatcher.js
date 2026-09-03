export async function dispatchQueue(batch, env, {
	consumeInbound,
	consumeProvisioning,
	consumeEmailEvents,
	consumeSentSync,
	consumeAlerts,
}) {
	if (typeof consumeInbound !== 'function' || typeof consumeEmailEvents !== 'function') {
		throw new TypeError('Queue consumers are required');
	}
	const alertQueues = new Set([
		`${env.INBOUND_SYNC_QUEUE_NAME || 'cloud-mail-stalwart-inbound'}-dlq`,
		`${env.PROVISIONING_QUEUE_NAME || 'cloud-mail-stalwart-provisioning'}-dlq`,
		`${env.SENT_SYNC_QUEUE_NAME || 'cloud-mail-stalwart-sent'}-dlq`,
		`${env.EMAIL_EVENTS_QUEUE_NAME || 'cloud-mail-email-events'}-dlq`,
	]);
	if (alertQueues.has(batch.queue)) {
		if (typeof consumeAlerts !== 'function') throw new TypeError('Alert queue consumer is required');
		return consumeAlerts(batch, env);
	}
	if (batch.queue === (env.INBOUND_SYNC_QUEUE_NAME || 'cloud-mail-stalwart-inbound')) {
		return consumeInbound(batch, env);
	}
	if (batch.queue === (env.PROVISIONING_QUEUE_NAME || 'cloud-mail-stalwart-provisioning')) {
		if (typeof consumeProvisioning !== 'function') {
			throw new TypeError('Provisioning queue consumer is required');
		}
		return consumeProvisioning(batch, env);
	}
	if (batch.queue === (env.SENT_SYNC_QUEUE_NAME || 'cloud-mail-stalwart-sent')) {
		if (typeof consumeSentSync !== 'function') throw new TypeError('Sent sync queue consumer is required');
		return consumeSentSync(batch, env);
	}
	if (batch.queue === (env.EMAIL_EVENTS_QUEUE_NAME || 'email-events')) {
		return consumeEmailEvents(batch, env);
	}
	throw new Error(`Unsupported queue: ${batch.queue}`);
}

export default dispatchQueue;
