/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { QueueService } from '@/core/QueueService.js';
import { InboxProcessorService } from '@/queue/processors/InboxProcessorService.js';
import { JsonLd } from '@/core/activitypub/JsonLdService.js';
import { CONTEXT } from '@/core/activitypub/misc/contexts.js';
import { assertionKeys, renderMultikey, signActivity, verifyActivity } from '@/core/activitypub/misc/ed25519.js';
import { parseMessageSignature, signMessage } from '@/core/activitypub/misc/http-message-signatures.js';
import type { IActivity } from '@/core/activitypub/type.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';

describe('Ed25519 integrity proofs', () => {
	const actor = 'https://example.org/users/alice';
	const { privateKey, publicKey } = generateKeyPairSync('rsa', {
		modulusLength: 2048,
		privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
		publicKeyEncoding: { type: 'spki', format: 'pem' },
	});
	const key = renderMultikey(actor, privateKey);
	const keys = assertionKeys({ id: actor, type: 'Person', assertionMethod: [key] });
	const activity: IActivity = {
		'@context': JSON.parse(JSON.stringify(CONTEXT)),
		type: 'Create',
		id: 'https://example.org/notes/1/activity',
		actor,
		object: { type: 'Note', content: 'こんにちは', attributedTo: actor },
	};

	test('verifies the W3C eddsa-jcs-2022 vector (vc-di-eddsa, example 39)', () => {
		const multikey = 'z6MkrJVnaZkeFzdQyMZu1cgjg7k1pZZ6pvBQ7XJPt4swbTQ2';
		const method = `did:key:${multikey}#${multikey}`;
		const context = ['https://www.w3.org/ns/credentials/v2', 'https://www.w3.org/ns/credentials/examples/v2'];
		const credential = {
			'@context': context,
			id: 'urn:uuid:58172aac-d8ba-11ed-83dd-0b3aef56cc33',
			type: ['VerifiableCredential', 'AlumniCredential'],
			name: 'Alumni Credential',
			description: 'A minimum viable example of an Alumni Credential.',
			issuer: 'https://vc.example/issuers/5678',
			validFrom: '2023-01-01T00:00:00Z',
			credentialSubject: { id: 'did:example:abcdefgh', alumniOf: 'The School of Examples' },
			proof: {
				'@context': context,
				type: 'DataIntegrityProof',
				cryptosuite: 'eddsa-jcs-2022',
				created: '2023-02-24T23:36:38Z',
				verificationMethod: method,
				proofPurpose: 'assertionMethod',
				proofValue: 'z2HnFSSPPBzR36zdDgK8PbEHeXbR56YF24jwMpt3R1eHXQzJDMWS93FCzpvJpwTWd3GAVFuUfjoJdcnTMuVor51aX',
			},
		};
		expect(verifyActivity(credential, new Map([[method, multikey]]))).toMatchObject({ id: credential.id });
	});

	test('verifies serialized activities and detects changes to the note or actor', () => {
		const signed = JSON.parse(JSON.stringify(signActivity(activity, actor, privateKey)));
		expect(verifyActivity(signed, keys)).toEqual(activity);
		expect(verifyActivity({ ...signed, actor: `${actor}2` }, keys)).toBe(false);
		signed.object.content = 'changed';
		expect(verifyActivity(signed, keys)).toBe(false);
	});

	test('discards appended contexts and rejects reordered or missing contexts', () => {
		const signed = JSON.parse(JSON.stringify(signActivity(activity, actor, privateKey)));
		signed['@context'].push('https://example.net/extra');
		expect(verifyActivity(signed, keys)).toEqual(activity);
		signed['@context'].reverse();
		expect(verifyActivity(signed, keys)).toBe(false);
		delete signed['@context'];
		expect(verifyActivity(signed, keys)).toBe(false);
	});

	test('requires authorization by the actor, including referenced keys', () => {
		const person = { id: actor, type: 'Person', verificationMethod: [key] };
		expect(assertionKeys(person).size).toBe(0);
		expect(assertionKeys({ ...person, assertionMethod: key.id })).toEqual(keys);
		expect(assertionKeys({ ...person, assertionMethod: { ...key, controller: `${actor}2` } }).size).toBe(0);
		expect(signActivity(activity, `${actor}2`, privateKey)).toBe(activity);
	});

	test('distinguishes unusable proofs from invalid signatures', () => {
		const signed = JSON.parse(JSON.stringify(signActivity(activity, actor, privateKey)));
		expect(verifyActivity(signed, new Map())).toBeNull();
		expect(verifyActivity({ ...signed, proof: [{ ...signed.proof, expires: '2000-01-01T00:00:00Z' }] }, keys)).toBeNull();
		signed.proof.proofValue = 'z0';
		expect(verifyActivity(signed, keys)).toBe(false);
	});

	test('retains both proofs for relay deliveries', async () => {
		const jsonLd = new JsonLd({} as HttpRequestService);
		const signed = signActivity(activity, actor, privateKey);
		const relayed = await jsonLd.signRsaSignature2017(signed, privateKey, `${actor}#main-key`);
		expect(verifyActivity(relayed, keys)).toEqual(activity);
		expect(await jsonLd.verifyRsaSignature2017(relayed, publicKey)).toBe(true);
	});

	test('queues the signed body with its matching HTTP digest for single and bulk delivery', async () => {
		const add = vi.fn();
		const addBulk = vi.fn();
		const queue: QueueService = Object.assign(Object.create(QueueService.prototype), {
			config: { url: 'https://example.org' },
			userKeypairService: { getUserKeypair: async () => ({ privateKey }) },
			deliverQueue: { add, addBulk },
		});
		const user = { id: 'alice' };
		const inbox = 'https://example.net/inbox';
		await queue.deliver(user, activity, inbox, false);
		await queue.deliverMany(user, activity, new Map([[inbox, true]]));
		for (const job of [add.mock.calls[0][1], addBulk.mock.calls[0][0][0].data]) {
			expect(verifyActivity(JSON.parse(job.content), keys)).toEqual(activity);
			expect(job.digest).toBe('SHA-256=' + createHash('sha256').update(job.content).digest('base64'));
		}
		expect(activity.proof).toBeUndefined();
	});

	function createProcessor() {
		const user = { uri: actor, host: 'example.org' };
		const resolve = vi.fn(async () => ({ id: actor, type: 'Person', assertionMethod: [key] }));
		const performActivity = vi.fn();
		const getAuthUserFromKeyId = vi.fn();
		const processor: InboxProcessorService = Object.assign(Object.create(InboxProcessorService.prototype), {
			logger: { debug: vi.fn(), isLevelEnabled: () => false },
			utilityService: {
				toPuny: (host: string) => host,
				extractDbHost: (uri: string) => new URL(uri).host,
				isFederationAllowedHost: () => true,
				isSelfHost: () => false,
			},
			proofKeys: { fetch: (uri: string, load: () => Promise<unknown>) => load() },
			apResolverService: { createResolver: async () => ({ resolve }) },
			apDbResolverService: { getAuthUserFromKeyId, getAuthUserFromApId: async () => ({ user, key: null }) },
			apInboxService: { performActivity },
			apRequestChart: { inbox: vi.fn() },
			federationChart: { inbox: vi.fn() },
			meta: { enableStatsForFederatedInstances: false },
			federatedInstanceService: { fetch: async () => null },
		});
		return { processor, user, resolve, performActivity, getAuthUserFromKeyId };
	}

	test('accepts an Ed25519 HTTP signature without a proof or RSA key only for an authorized key', async () => {
		const { processor, performActivity } = createProcessor();
		const url = 'https://remote.example/inbox';
		const body = JSON.stringify(activity);
		const headers = signMessage({ method: 'POST', url, headers: {} }, actor, privateKey, 'ed25519', body);
		const signature = parseMessageSignature('POST', url, headers, body);
		const job = { data: { activity, signature } } as Parameters<InboxProcessorService['process']>[0];
		await expect(processor.process(job)).resolves.toBe('ok');
		signature.keyId = `${actor}#other`;
		await expect(processor.process(job)).rejects.toThrow('http-signature verification failed');
		expect(performActivity).toHaveBeenCalledTimes(1);
	});

	test('authenticates the original actor through a relay and rejects tampering before HTTP fallback', async () => {
		const { processor, user, resolve, performActivity, getAuthUserFromKeyId } = createProcessor();
		const signed = signActivity(activity, actor, privateKey);
		const job = {
			data: { activity: signed, signature: { keyId: 'https://relay.example/actor#main-key' } },
		} as Parameters<InboxProcessorService['process']>[0];
		await expect(processor.process(job)).resolves.toBe('ok');
		expect(resolve).toHaveBeenCalledWith(actor);
		expect(performActivity.mock.calls[0][0]).toBe(user);
		job.data.activity = { ...signed, object: 'https://example.org/notes/2' };
		await expect(processor.process(job)).rejects.toThrow('invalid Ed25519 proof');
		expect(getAuthUserFromKeyId).not.toHaveBeenCalled();
		expect(performActivity).toHaveBeenCalledTimes(1);
	});
});
