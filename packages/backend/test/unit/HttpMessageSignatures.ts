/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { ApRequestCreator, ApRequestService } from '@/core/activitypub/ApRequestService.js';
import { renderMultikey } from '@/core/activitypub/misc/ed25519.js';
import { acceptSignature, parseChallenge, parseMessageSignature, signMessage, verifyMessageSignature } from '@/core/activitypub/misc/http-message-signatures.js';
import { ActivityPubServerService } from '@/server/ActivityPubServerService.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
	modulusLength: 2048,
	privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
	publicKeyEncoding: { format: 'pem', type: 'spki' },
});
const actor = 'https://local.example/users/alice';
const url = 'https://remote.example/inbox?x=%2F';
const body = JSON.stringify({ type: 'Follow', actor, id: 'https://local.example/follows/1', object: 'https://remote.example/users/bob' });
const post = ApRequestCreator.createPost({ url, body, additionalHeaders: {} });
const multikey = renderMultikey(actor, privateKey).publicKeyMultibase;

describe('ActivityPub HTTP Message Signatures', () => {
	test('verifies RFC 9421 Appendix B.2.6 with the public key in B.1.4', () => {
		const signingString = [
			'"date": Tue, 20 Apr 2021 02:07:55 GMT',
			'"@method": POST',
			'"@path": /foo',
			'"@authority": example.com',
			'"content-type": application/json',
			'"content-length": 18',
			'"@signature-params": ("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
		].join('\n');
		expect(verifyMessageSignature({
			rfc9421: true,
			keyId: 'test-key-ed25519',
			algorithm: null,
			signingString,
			signature: 'wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==',
		}, 'ed25519', 'z6Mkh4LmfP1ev9MNPGr7JbEbtD6BD4fsu1duEj83PMCs3xHG')).toBe(true);
	});

	test('accepts independently signed RSA requests without an explicit algorithm', () => {
		const digest = `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
		const params = `("@method" "@target-uri" "content-digest");keyid="${actor}#main-key";created=${Math.floor(Date.now() / 1000)}`;
		const base = `"@method": POST\n"@target-uri": ${url}\n"content-digest": ${digest}\n"@signature-params": ${params}`;
		const headers = {
			'content-digest': digest,
			'signature-input': `ap=${params}`,
			signature: `ap=:${sign('sha256', Buffer.from(base), privateKey).toString('base64')}:`,
		};
		const parsed = parseMessageSignature('POST', url, headers, Buffer.from(body));
		expect(verifyMessageSignature(parsed, 'rsa-v1_5-sha256', publicKey)).toBe(true);
	});

	test.each(['ed25519', 'rsa-v1_5-sha256'] as const)('binds GET and POST to the exact target for %s', algorithm => {
		const key = algorithm === 'ed25519' ? multikey : publicKey;
		for (const request of [post, ApRequestCreator.createGet({ url, additionalHeaders: {} })]) {
			const content = request.method === 'POST' ? body : undefined;
			const fields = signMessage(request, actor, privateKey, algorithm, content);
			const parsed = parseMessageSignature(request.method, url, fields, content);
			expect(verifyMessageSignature(JSON.parse(JSON.stringify(parsed)), algorithm, key)).toBe(true);
			const changed = parseMessageSignature(request.method, url + 'a', fields, content);
			expect(verifyMessageSignature(changed, algorithm, key)).toBe(false);
			expect(fields.digest).toBeUndefined();
			expect(fields.host).toBeUndefined();
		}
	});

	test('rejects changed bodies, expired signatures, missing coverage and mismatched labels', () => {
		const fields = signMessage(post, actor, privateKey, 'ed25519', body);
		const input = fields['signature-input'];
		expect(() => parseMessageSignature('POST', url, fields, body + ' ')).toThrow();
		for (const bad of [
			input.replace(/created=\d+/, 'created=1'),
			input + ';expires=1',
			input.replace(' "content-digest"', ''),
			input.replace('"@target-uri"', '"@path"'),
			input.replace('sig1=', 'sig2='),
		]) {
			expect(() => parseMessageSignature('POST', url, { ...fields, 'signature-input': bad }, body)).toThrow();
		}
		expect(parseChallenge('sig1=("@method");alg="ed25519"', 'POST', actor)).toBeNull();
	});

	test('keeps the legacy inbox path and rejects malformed RFC 9421 without a downgrade', async () => {
		const inbox = vi.fn();
		const server = Object.assign(Object.create(ActivityPubServerService.prototype), {
			config: { url: 'https://remote.example', host: 'remote.example' },
			meta: { federation: 'all' },
			queueService: { inbox },
		});
		const deliver = (fields: Record<string, string>) => {
			const headers = { ...fields, host: 'remote.example' };
			const raw = { method: 'POST', url: '/inbox?x=%2F', headers };
			const code = vi.fn();
			server.inbox({ ...raw, raw, rawBody: Buffer.from(body), body: JSON.parse(body) }, { code, header: vi.fn() });
			return code.mock.calls[0][0];
		};
		const legacy = await ApRequestCreator.signLegacy(post, { keyId: `${actor}#main-key`, privateKeyPem: privateKey });
		expect(deliver(legacy.request.headers)).toBe(202);
		expect(deliver({ ...legacy.request.headers, 'signature-input': 'invalid' })).toBe(401);
		expect(deliver(signMessage(post, actor, privateKey, 'ed25519', body))).toBe(202);
		expect(verifyMessageSignature(inbox.mock.calls[1][1], 'ed25519', multikey)).toBe(true);
		expect(inbox).toHaveBeenCalledTimes(2);
	});

	test('honors a challenge once, caches only the algorithm and falls back to legacy RSA', async () => {
		const send = vi.fn()
			.mockResolvedValueOnce(new Response(null, { status: 401, headers: { 'Accept-Signature': acceptSignature.replace('sig1=', 'peer=') + ';nonce="abc"' } }))
			.mockResolvedValueOnce(new Response(null, { status: 202 }))
			.mockResolvedValueOnce(new Response(null, { status: 400 }))
			.mockResolvedValueOnce(new Response(null, { status: 202 }))
			.mockResolvedValueOnce(new Response(null, { status: 503 }));
		const service = new ApRequestService(...[
			{ url: 'https://local.example', userAgent: 'Misskey' },
			{ getUserKeypair: async () => ({ privateKey }) },
			{ send }, { getLogger: vi.fn() }, {},
		] as unknown as ConstructorParameters<typeof ApRequestService>);
		const deliver = () => service.signedPost({ id: 'alice' }, url, body);
		try {
			await deliver();
			await deliver();
			await expect(deliver()).rejects.toMatchObject({ statusCode: 503 });
			const headers = send.mock.calls.map(call => call[1].headers);
			expect(headers).toHaveLength(5);
			expect(headers[0].signature).toContain('rsa-sha256');
			expect(headers[1]['signature-input']).toMatch(/^peer=.*;nonce="abc"/);
			expect(headers[2]['signature-input']).not.toContain('nonce');
			for (const fields of headers.slice(1, 3)) {
				expect(verifyMessageSignature(parseMessageSignature('POST', url, fields, body), 'ed25519', multikey)).toBe(true);
			}
			expect(headers[3].signature).toContain('rsa-sha256');
		} finally {
			service.onApplicationShutdown();
		}
	});
});
