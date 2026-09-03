const DEFAULTS = Object.freeze({
	host: '0.0.0.0',
	port: 3000,
	requestTimeoutMs: 15_000,
	stalwartSmtpHost: 'stalwart',
	stalwartSmtpPort: 25,
	stalwartImapHost: 'stalwart',
	stalwartImapPort: 143,
});

function required(env, name, readSecretFile) {
	const fileName = env[`${name}_FILE`]?.trim();
	const value = fileName
		? readSecretFile(fileName, 'utf8').trim()
		: env[name]?.trim();
	if (!value) throw new Error(`Missing required environment variable: ${name}`);
	return value;
}

function positiveInteger(value, name, fallback) {
	const parsed = Number(value ?? fallback);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new TypeError(`${name} must be a positive integer`);
	}
	return parsed;
}

function httpUrl(value, name) {
	const url = new URL(value);
	if (!['http:', 'https:'].includes(url.protocol)) {
		throw new TypeError(`${name} must use http or https`);
	}
	return url.toString().replace(/\/$/, '');
}

export function loadConfig(env = process.env, { readSecretFile = readFileSync } = {}) {
	const hmacSecret = required(env, 'BRIDGE_HMAC_SECRET', readSecretFile);
	if (Buffer.byteLength(hmacSecret, 'utf8') < 32) {
		throw new Error('BRIDGE_HMAC_SECRET must be at least 32 bytes');
	}

	return Object.freeze({
		host: env.BRIDGE_HOST?.trim() || env.HOST?.trim() || DEFAULTS.host,
		port: positiveInteger(env.BRIDGE_PORT ?? env.PORT, 'BRIDGE_PORT', DEFAULTS.port),
		requestTimeoutMs: positiveInteger(
			env.BRIDGE_REQUEST_TIMEOUT_MS,
			'BRIDGE_REQUEST_TIMEOUT_MS',
			DEFAULTS.requestTimeoutMs,
		),
		bridgeStateDir: env.BRIDGE_STATE_DIR?.trim() || '/var/lib/mail-bridge',
		hmacSecret,
		stalwartBaseUrl: httpUrl(
			required(env, 'STALWART_BASE_URL', readSecretFile),
			'STALWART_BASE_URL',
		),
		stalwartApiToken: required(env, 'STALWART_API_TOKEN', readSecretFile),
		stalwartSmtpHost: env.STALWART_SMTP_HOST?.trim() || DEFAULTS.stalwartSmtpHost,
		stalwartSmtpPort: positiveInteger(
			env.STALWART_SMTP_PORT,
			'STALWART_SMTP_PORT',
			DEFAULTS.stalwartSmtpPort,
		),
		stalwartImapHost: env.STALWART_IMAP_HOST?.trim() || DEFAULTS.stalwartImapHost,
		stalwartImapPort: positiveInteger(
			env.STALWART_IMAP_PORT,
			'STALWART_IMAP_PORT',
			DEFAULTS.stalwartImapPort,
		),
		stalwartImapUser: required(env, 'STALWART_IMAP_USER', readSecretFile),
		stalwartImapPassword: required(env, 'STALWART_IMAP_PASSWORD', readSecretFile),
	});
}

export { DEFAULTS };
import { readFileSync } from 'node:fs';
