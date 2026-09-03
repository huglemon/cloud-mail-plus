import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const VALID_ENV = {
	BRIDGE_HMAC_SECRET: 'a'.repeat(32),
	STALWART_BASE_URL: 'http://stalwart:8080/',
	STALWART_API_TOKEN: 'test-token',
	STALWART_IMAP_USER: 'bridge@aigenerateall.com',
	STALWART_IMAP_PASSWORD: 'test-password',
};

describe('bridge config', () => {
	it('loads private-network defaults without exposing secret values', () => {
		const config = loadConfig(VALID_ENV);
		expect(config).toMatchObject({
			host: '0.0.0.0',
			port: 3000,
			stalwartBaseUrl: 'http://stalwart:8080',
			stalwartSmtpHost: 'stalwart',
			stalwartSmtpPort: 25,
		});
	});

	it('rejects absent or weak authentication configuration', () => {
		expect(() => loadConfig({ ...VALID_ENV, BRIDGE_HMAC_SECRET: '' }))
			.toThrow('BRIDGE_HMAC_SECRET');
		expect(() => loadConfig({ ...VALID_ENV, BRIDGE_HMAC_SECRET: 'too-short' }))
			.toThrow('at least 32 bytes');
		expect(() => loadConfig({ ...VALID_ENV, STALWART_API_TOKEN: '' }))
			.toThrow('STALWART_API_TOKEN');
	});

	it('loads secrets from Docker secret file variables', () => {
		const secrets = new Map([
			['/run/secrets/hmac', `${'h'.repeat(32)}\n`],
			['/run/secrets/token', 'api-token\n'],
		]);
		const config = loadConfig({
			BRIDGE_HMAC_SECRET_FILE: '/run/secrets/hmac',
			STALWART_API_TOKEN_FILE: '/run/secrets/token',
			STALWART_BASE_URL: 'http://stalwart:8080',
			STALWART_IMAP_USER: 'bridge@aigenerateall.com',
			STALWART_IMAP_PASSWORD: 'test-password',
			HOST: '0.0.0.0',
			PORT: '8080',
		}, {
			readSecretFile: (path) => secrets.get(path),
		});

		expect(config).toMatchObject({
			hmacSecret: 'h'.repeat(32),
			stalwartApiToken: 'api-token',
			host: '0.0.0.0',
			port: 8080,
		});
	});
});
