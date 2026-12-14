/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, createPrivateKey, createPublicKey, hkdfSync, sign, verify } from 'node:crypto';
import { base58 } from '@scure/base';
import canonicalize from 'canonicalize';
import { getApId } from '../type.js';
import type { IActivity, IObject } from '../type.js';

// RFC 8410 PrivateKeyInfo prefix for a 32-byte Ed25519 seed.
const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
const ed25519Pub = Buffer.from([0xed, 0x01]);

export function signingKey(actor: string, privateKey: string) {
	// Reuse the account's secret entropy, independent of PEM formatting or PKCS#1 migration.
	const { d } = createPrivateKey(privateKey).export({ format: 'jwk' });
	if (!d) throw new Error('Missing private exponent');
	const seed = hkdfSync('sha256', Buffer.from(d, 'base64url'), actor, 'Misskey ActivityPub Ed25519 v1', 32);
	return createPrivateKey({
		key: Buffer.concat([pkcs8Prefix, new Uint8Array(seed)]),
		format: 'der',
		type: 'pkcs8',
	});
}

export function renderMultikey(actor: string, privateKey: string) {
	const { x } = createPublicKey(signingKey(actor, privateKey)).export({ format: 'jwk' });
	return {
		id: `${actor}#ed25519-key`,
		type: 'Multikey',
		controller: actor,
		publicKeyMultibase: 'z' + base58.encode(Buffer.concat([ed25519Pub, Buffer.from(x!, 'base64url')])),
	};
}

// W3C eddsa-jcs-2022: hash the proof configuration and the document separately.
function proofInput(document: IObject, options: object) {
	const config = { ...options, '@context': document['@context'] };
	const hash = (value: object) => createHash('sha256').update(canonicalize(value)!).digest();
	return Buffer.concat([hash(config), hash(document)]);
}

export function signActivity(activity: IActivity, actor: string, privateKey: string): IActivity {
	if (activity.proof != null || activity.signature != null || getApId(activity.actor) !== actor) return activity;

	const options = {
		'@context': activity['@context'],
		type: 'DataIntegrityProof',
		cryptosuite: 'eddsa-jcs-2022',
		created: new Date().toISOString(),
		verificationMethod: `${actor}#ed25519-key`,
		proofPurpose: 'assertionMethod',
	};
	const signature = sign(null, proofInput(activity, options), signingKey(actor, privateKey));
	return { ...activity, proof: { ...options, proofValue: 'z' + base58.encode(signature) } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value != null && !Array.isArray(value);
}

export function getEd25519Proof(activity: IObject) {
	const proofs = Array.isArray(activity.proof) ? activity.proof : [activity.proof];
	return proofs.filter(isRecord).find(p => p.type === 'DataIntegrityProof' && p.cryptosuite === 'eddsa-jcs-2022');
}

export function assertionKeys(actor: IObject) {
	const assertions = Array.isArray(actor.assertionMethod) ? actor.assertionMethod : [actor.assertionMethod];
	const methods = Array.isArray(actor.verificationMethod) ? actor.verificationMethod : [actor.verificationMethod];
	const keys = new Map<string, string>();
	for (const assertion of assertions) {
		const key = typeof assertion === 'string' ? methods.find(m => isRecord(m) && m.id === assertion) : assertion;
		if (!isRecord(key) || key.type !== 'Multikey' || key.controller !== actor.id) continue;
		if (typeof key.id !== 'string' || !URL.canParse(key.id) || typeof key.publicKeyMultibase !== 'string') continue;
		keys.set(key.id, key.publicKeyMultibase);
	}
	return keys;
}

export function ed25519PublicKey(multikey: string) {
	if (!multikey.startsWith('z') || multikey.length !== 48) return null;
	const bytes = Buffer.from(base58.decode(multikey.slice(1)));
	if (bytes.length !== 34 || !bytes.subarray(0, 2).equals(ed25519Pub)) return null;
	return createPublicKey({
		format: 'jwk',
		key: { kty: 'OKP', crv: 'Ed25519', x: bytes.subarray(2).toString('base64url') },
	});
}

// null means that the proof cannot be used and another authentication method may be tried.
export function verifyActivity<T extends IObject & Pick<IActivity, 'signature'>>(activity: T, keys: Map<string, string>): T | false | null {
	const proof = getEd25519Proof(activity);
	if (!proof) return null;
	const { proofValue, ...options } = proof;
	if (options.proofPurpose !== 'assertionMethod' || typeof options.verificationMethod !== 'string') return false;
	if (options.domain != null || options.challenge != null || options.previousProof != null) return null;
	if (options.expires != null && !(typeof options.expires === 'string' && Date.parse(options.expires) > Date.now())) return null;
	if (options.created != null && (typeof options.created !== 'string' || !Number.isFinite(Date.parse(options.created)))) return false;
	const multikey = keys.get(options.verificationMethod);
	if (!multikey) return null;
	if (typeof proofValue !== 'string' || !proofValue.startsWith('z') || proofValue.length > 89) return false;

	try {
		const publicKey = ed25519PublicKey(multikey);
		if (!publicKey) return null;
		// FEP-8b32: a legacy LD signature is added after the integrity proof.
		const document = { ...activity };
		delete document.proof;
		delete document.signature;
		// W3C eddsa-jcs-2022 §3.3.2: discard any contexts appended after signing.
		const context = options['@context'];
		if (context !== undefined) {
			if (context == null || (typeof context !== 'string' && !Array.isArray(context) && !isRecord(context))) return false;
			const signed = Array.isArray(context) ? context : [context];
			const received = document['@context'];
			const entries = Array.isArray(received) ? received : [received];
			if (canonicalize(signed) !== canonicalize(entries.slice(0, signed.length))) return false;
			document['@context'] = context;
		}
		if (!verify(null, proofInput(document, options), publicKey, base58.decode(proofValue.slice(1)))) return false;
		return document;
	} catch {
		return false;
	}
}
