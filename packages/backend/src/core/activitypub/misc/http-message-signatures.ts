/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { isInnerList, parseDictionary, serializeDictionary, serializeInnerList, serializeItem } from 'structured-headers';
import { ed25519PublicKey, signingKey } from './ed25519.js';
import type { InnerList, Parameters } from 'structured-headers';

export type MessageAlgorithm = 'ed25519' | 'rsa-v1_5-sha256';
export type MessageSignature = {
	rfc9421: true;
	keyId: string;
	algorithm: MessageAlgorithm | null;
	signingString: string;
	signature: string;
};

type Headers = Record<string, string | string[] | undefined>;
type Challenge = { label: string; input: InnerList; algorithm: MessageAlgorithm };

export const acceptSignature = 'sig1=("@method" "@target-uri" "content-digest");created;alg="ed25519"';

function requiredComponents(method: string) {
	return method === 'POST' ? ['@method', '@target-uri', 'content-digest'] : ['@method', '@target-uri'];
}

// ActivityPub profile: bind the full target including its query, and the body for POST.
function signatureBase(method: string, target: string, headers: Headers, input: InnerList) {
	const components = new Map<string, string>();
	const url = new URL(target);
	for (const [name, params] of input[0]) {
		if (typeof name !== 'string' || params.size || components.has(name)) throw new Error('Invalid signature component');
		let value: string | string[] | undefined;
		switch (name) {
			case '@method': value = method; break;
			case '@target-uri': value = target; break;
			case '@authority': value = url.host; break;
			case '@scheme': value = url.protocol.slice(0, -1); break;
			case '@path': value = url.pathname; break;
			case '@query': value = url.search || '?'; break;
			case 'content-digest':
			case 'content-type':
			case 'content-length':
			case 'date':
			case 'accept':
			case 'host':
			case 'user-agent':
				value = headers[name];
				break;
			default: throw new Error('Unsupported signature component');
		}
		if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new Error('Invalid signed field');
		components.set(name, value.trim());
	}
	if (!requiredComponents(method).every(name => components.has(name))) throw new Error('Incomplete signature coverage');
	const lines = Array.from(components, ([name, value]) => `${serializeItem(name)}: ${value}`);
	lines.push(`"@signature-params": ${serializeInnerList(input)}`);
	return lines.join('\n');
}

export function parseMessageSignature(method: string, target: string, headers: Headers, body?: Buffer | string): MessageSignature {
	const inputHeader = headers['signature-input'];
	const signatureHeader = headers.signature;
	if (typeof inputHeader !== 'string' || typeof signatureHeader !== 'string') throw new Error('Missing signature');
	const inputs = parseDictionary(inputHeader);
	const signatures = parseDictionary(signatureHeader);
	if (inputs.size !== 1 || signatures.size !== 1) throw new Error('Expected one signature');
	const [label, input] = [...inputs][0];
	const signature = signatures.get(label);
	if (!isInnerList(input) || !signature || signature[1].size || !(signature[0] instanceof ArrayBuffer)) {
		throw new Error('Invalid signature fields');
	}
	const params = input[1];
	const keyId = params.get('keyid');
	const algorithm = params.get('alg') ?? null;
	const created = params.get('created');
	const expires = params.get('expires');
	const now = Math.floor(Date.now() / 1000);
	if (typeof keyId !== 'string' || !['http:', 'https:'].includes(new URL(keyId).protocol)) throw new Error('Invalid key id');
	if (algorithm !== null && algorithm !== 'ed25519' && algorithm !== 'rsa-v1_5-sha256') throw new Error('Unsupported algorithm');
	if (typeof created !== 'number' || !Number.isSafeInteger(created) || Math.abs(now - created) > 300) throw new Error('Invalid creation time');
	if (expires !== undefined && (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= now || expires <= created)) {
		throw new Error('Invalid expiration time');
	}
	if (method === 'POST') {
		const digest = headers['content-digest'];
		if (typeof digest !== 'string' || body == null) throw new Error('Missing content digest');
		const hash = parseDictionary(digest).get('sha-256');
		if (!hash || hash[1].size || !(hash[0] instanceof ArrayBuffer) || !createHash('sha256').update(body).digest().equals(Buffer.from(hash[0]))) {
			throw new Error('Invalid content digest');
		}
	}
	return {
		rfc9421: true,
		keyId,
		algorithm,
		signingString: signatureBase(method, target, headers, input),
		signature: Buffer.from(signature[0]).toString('base64'),
	};
}

export function verifyMessageSignature(message: MessageSignature, algorithm: MessageAlgorithm, key: string): boolean {
	if (message.algorithm != null && message.algorithm !== algorithm) return false;
	try {
		const ed = algorithm === 'ed25519';
		const publicKey = ed ? ed25519PublicKey(key) : createPublicKey(key);
		if (publicKey?.asymmetricKeyType !== (ed ? 'ed25519' : 'rsa')) return false;
		return verify(ed ? null : 'sha256', Buffer.from(message.signingString), publicKey, Buffer.from(message.signature, 'base64'));
	} catch {
		return false;
	}
}

export function parseChallenge(header: string | null, method: string, actor: string): Challenge | null {
	if (!header) return null;
	try {
		for (const [label, input] of parseDictionary(header)) {
			if (!isInnerList(input)) continue;
			const [items, params] = input;
			const algorithm = params.get('alg') ?? 'rsa-v1_5-sha256';
			if (algorithm !== 'ed25519' && algorithm !== 'rsa-v1_5-sha256') continue;
			const keyId = actor + (algorithm === 'ed25519' ? '#ed25519-key' : '#main-key');
			if (params.has('keyid') && params.get('keyid') !== keyId) continue;
			if ([...params].some(([k, v]) => {
				if (k === 'created' || k === 'expires') return v !== true;
				return !['alg', 'keyid', 'nonce', 'tag'].includes(k) || typeof v !== 'string';
			})) continue;
			const names = items.map(([name]) => name);
			if (!requiredComponents(method).every(name => names.includes(name))) continue;
			if (new Set(names).size !== items.length || items.some(([name, options]) =>
				options.size || typeof name !== 'string' || !['@method', '@target-uri', '@authority', '@scheme', '@path', '@query', 'date', 'host',
					...(method === 'POST' ? ['content-digest', 'content-type'] : ['accept'])].includes(name))) continue;
			return { label, input, algorithm };
		}
	} catch {
		// Ignore malformed challenges from peers.
	}
	return null;
}

export function signMessage(request: { url: string; method: string; headers: Record<string, string> }, actor: string, privateKey: string, preference: MessageAlgorithm | Challenge, body?: string) {
	const { method, headers } = request;
	const url = new URL(request.url);
	url.hash = '';
	const challenge = typeof preference === 'string' ? null : preference;
	const algorithm = typeof preference === 'string' ? preference : preference.algorithm;
	const ed = algorithm === 'ed25519';
	const created = Math.floor(Date.now() / 1000);
	const params: Parameters = new Map(challenge?.input[1]);
	params.set('created', created);
	if (params.has('expires')) params.set('expires', created + 300);
	params.set('keyid', actor + (ed ? '#ed25519-key' : '#main-key'));
	params.set('alg', algorithm);
	const input: InnerList = [challenge?.input[0] ?? requiredComponents(method).map(name => [name, new Map()]), params];
	const label = challenge?.label ?? 'sig1';
	const fields = { ...headers };
	delete fields.digest;
	delete fields.host;
	if (body !== undefined) fields['content-digest'] = serializeDictionary({ 'sha-256': createHash('sha256').update(body).digest() });
	const base = signatureBase(method, url.href, { ...fields, host: url.host }, input);
	const key = ed ? signingKey(actor, privateKey) : createPrivateKey(privateKey);
	const signature = sign(ed ? null : 'sha256', Buffer.from(base), key);
	fields['signature-input'] = serializeDictionary(new Map([[label, input]]));
	fields.signature = serializeDictionary(new Map([[label, [signature, new Map()]]]));
	return fields;
}
