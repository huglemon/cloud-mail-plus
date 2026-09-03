import app from './hono/webs';
import { email } from './email/email';
import userService from './service/user-service';
import verifyRecordService from './service/verify-record-service';
import emailService from './service/email-service';
import r2Service from './service/r2-service';
import oauthService from "./service/oauth-service";
import emailEventService from './service/email-event-service';
import {
	consumeInboundBatch,
	recoverInboundSync,
} from './service/inbound-sync-service';
import { dispatchQueue } from './service/queue-dispatcher';
import {
	consumeProvisioningBatch,
	dispatchDueProvisioningJobs,
} from './service/provisioning-queue-service';
import {
	consumeSentSyncBatch,
	recoverSentSync,
} from './service/sent-sync-outbox-service';
import { syncToStalwartSent } from './service/cf-email-service';
export { EmailAgent } from './agent/email-agent';
export { dispatchQueue } from './service/queue-dispatcher';

export default {
	 async fetch(req, env, ctx) {

		const url = new URL(req.url)

		if (url.pathname.startsWith('/api/')) {
			url.pathname = url.pathname.replace('/api', '')
			req = new Request(url.toString(), req)
			return app.fetch(req, env, ctx);
		}

		 if (['/static/','/attachments/'].some(p => url.pathname.startsWith(p))) {
			 return await r2Service.toObjResp( { env }, url.pathname.substring(1));
		 }

		return env.assets.fetch(req);
	},
	email: email,
	// Cloudflare Email Service delivery events (bounced/complained/...) arrive
	// here via the `email.sending` event subscription bound in wrangler.toml.
	async queue(batch, env, ctx) {
		await dispatchQueue(batch, env, {
			consumeInbound: consumeInboundBatch,
			consumeProvisioning: consumeProvisioningBatch,
			consumeSentSync: (nextBatch, nextEnv) => consumeSentSyncBatch(nextBatch, nextEnv, {
				deliver: syncToStalwartSent,
			}),
			consumeEmailEvents: (nextBatch, nextEnv) => emailEventService.consumeBatch(nextBatch, nextEnv),
		});
	},
	async scheduled(c, env, ctx) {
		if (c.cron === '*/5 * * * *') {
			const [inbound, provisioning, sentSync] = await Promise.all([
				recoverInboundSync(env),
				env.PROVISIONING_QUEUE
					? dispatchDueProvisioningJobs(env)
					: Promise.resolve({ dispatched: 0, failed: 0 }),
				recoverSentSync(env),
			]);
			if (inbound.failed > 0) console.error(`[inbound-sync] recovery failures=${inbound.failed}`);
			if (provisioning.failed > 0) console.error(`[provisioning] recovery failures=${provisioning.failed}`);
			if (sentSync.failed > 0) console.error(`[sent-sync] recovery failures=${sentSync.failed}`);
			return;
		}
		await verifyRecordService.clearRecord({ env })
		await userService.resetDaySendCount({ env })
		await emailService.completeReceiveAll({ env })
		await oauthService.clearNoBindOathUser({ env })
	},
};
