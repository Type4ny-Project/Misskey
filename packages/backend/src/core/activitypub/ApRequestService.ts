/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as crypto from 'node:crypto';
import { URL } from 'node:url';
import { promisify } from 'node:util';
import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { RsaKeyPair } from 'slacc';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { MiUser } from '@/models/User.js';
import { UserKeypairService } from '@/core/UserKeypairService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { discardResponseBody, HttpRequestService } from '@/core/HttpRequestService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { bindThis } from '@/decorators.js';
import type Logger from '@/logger.js';
import { validateContentTypeSetAsActivityPub } from '@/core/activitypub/misc/validator.js';
import { assertActivityMatchesUrl, FetchAllowSoftFailMask as FetchAllowSoftFailMask } from '@/core/activitypub/misc/check-against-url.js';
import { parseUntrustedHtml } from '@/misc/parse-untrusted-html.js';
import { MemoryKVCache } from '@/misc/cache.js';
import { StatusError } from '@/misc/status-error.js';
import { parseChallenge, signMessage, type MessageAlgorithm } from './misc/http-message-signatures.js';
import type { IObject } from './type.js';

type Request = {
	url: string;
	method: string;
	headers: Record<string, string>;
};

type Signed = {
	request: Request;
	signingString: string;
	signature: string;
	signatureHeader: string;
};

type PrivateKey = {
	privateKeyPem: string;
	keyId: string;
};

export class ApRequestCreator {
	static createPost(args: { url: string, body: string, digest?: string, additionalHeaders: Record<string, string> }): Request {
		const u = new URL(args.url);
		const digestHeader = args.digest ?? this.createDigest(args.body);

		return {
			url: u.href,
			method: 'POST',
			headers: this.#objectAssignWithLcKey({
				'Date': new Date().toUTCString(),
				'Host': u.host,
				'Content-Type': 'application/activity+json',
				'Digest': digestHeader,
			}, args.additionalHeaders),
		};
	}

	static async createSignedPost(args: { key: PrivateKey, url: string, body: string, digest?: string, additionalHeaders: Record<string, string> }): Promise<Signed> {
		return this.signLegacy(this.createPost(args), args.key);
	}

	static createDigest(body: string) {
		return `SHA-256=${crypto.createHash('sha256').update(body).digest('base64')}`;
	}

	static createGet(args: { url: string, additionalHeaders: Record<string, string> }): Request {
		const u = new URL(args.url);

		return {
			url: u.href,
			method: 'GET',
			headers: this.#objectAssignWithLcKey({
				'Accept': 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
				'Date': new Date().toUTCString(),
				'Host': u.host,
			}, args.additionalHeaders),
		};
	}

	static async createSignedGet(args: { key: PrivateKey, url: string, additionalHeaders: Record<string, string> }): Promise<Signed> {
		return this.signLegacy(this.createGet(args), args.key);
	}

	static async signLegacy(original: Request, key: PrivateKey): Promise<Signed> {
		const request = { ...original, headers: { ...original.headers } };
		const includeHeaders = ['(request-target)', 'date', 'host'];
		if (request.method === 'POST') includeHeaders.push('digest');
		const signingString = this.#genSigningString(request, includeHeaders);
		const sign = promisify(RsaKeyPair.prototype.sign).bind(RsaKeyPair.fromPem(key.privateKeyPem));
		const signature = (await sign(Buffer.from(signingString))).toString('base64');
		const signatureHeader = `keyId="${key.keyId}",algorithm="rsa-sha256",headers="${includeHeaders.join(' ')}",signature="${signature}"`;

		request.headers = this.#objectAssignWithLcKey(request.headers, {
			Signature: signatureHeader,
		});
		// node-fetch will generate this for us. if we keep 'Host', it won't change with redirects!
		delete request.headers['host'];

		return {
			request,
			signingString,
			signature,
			signatureHeader,
		};
	}

	static #genSigningString(request: Request, includeHeaders: string[]): string {
		request.headers = this.#lcObjectKey(request.headers);

		const results: string[] = [];

		for (const key of includeHeaders.map(x => x.toLowerCase())) {
			if (key === '(request-target)') {
				const url = new URL(request.url);
				const query = url.search || (url.href.split('#', 1)[0].endsWith('?') ? '?' : '');
				results.push(`(request-target): ${request.method.toLowerCase()} ${url.pathname}${query}`);
			} else {
				results.push(`${key}: ${request.headers[key]}`);
			}
		}

		return results.join('\n');
	}

	static #lcObjectKey(src: Record<string, string>): Record<string, string> {
		const dst: Record<string, string> = {};
		for (const key of Object.keys(src).filter(x => x !== '__proto__' && typeof src[x] === 'string')) dst[key.toLowerCase()] = src[key];
		return dst;
	}

	static #objectAssignWithLcKey(a: Record<string, string>, b: Record<string, string>): Record<string, string> {
		return Object.assign(this.#lcObjectKey(a), this.#lcObjectKey(b));
	}
}

@Injectable()
export class ApRequestService implements OnApplicationShutdown {
	private logger: Logger;
	private readonly algorithms = new MemoryKVCache<MessageAlgorithm>(60 * 60 * 1000, 4096);

	@bindThis
	public onApplicationShutdown() {
		this.algorithms.dispose();
	}

	constructor(
		@Inject(DI.config)
		private config: Config,

		private userKeypairService: UserKeypairService,
		private httpRequestService: HttpRequestService,
		private loggerService: LoggerService,
		private utilityService: UtilityService,
	) {
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
		this.logger = this.loggerService?.getLogger('ap-request'); // なぜか TypeError: Cannot read properties of undefined (reading 'getLogger') と言われる
	}

	@bindThis
	private async getPrivateKey(user: { id: MiUser['id'] }): Promise<PrivateKey> {
		const keypair = await this.userKeypairService.getUserKeypair(user.id);

		return {
			privateKeyPem: keypair.privateKey,
			keyId: `${this.config.url}/users/${user.id}#main-key`,
		};
	}

	@bindThis
	private async sendSigned(request: Request, key: PrivateKey, body?: string) {
		const { method, url } = request;
		const actor = key.keyId.split('#')[0];
		const cacheKey = `${method} ${new URL(url).origin}`;
		const preferred = this.algorithms.get(cacheKey);
		const send = async (choice?: MessageAlgorithm | NonNullable<ReturnType<typeof parseChallenge>>) => {
			const headers = choice
				? signMessage(request, actor, key.privateKeyPem, choice, body)
				: (await ApRequestCreator.signLegacy(request, key)).request.headers;
			return this.httpRequestService.send(url, { method, headers, body }, { throwErrorWhenResponseNotOk: false });
		};

		let res = await send(preferred);
		const challenge = res.redirected ? null : parseChallenge(res.headers.get('accept-signature'), method, actor);
		if (!res.redirected && (res.status === 400 || res.status === 401)) {
			// Retry only a rejected request, never a timeout or an accepted delivery.
			discardResponseBody(res);
			this.algorithms.delete(cacheKey);
			const retry = challenge ?? (preferred ? undefined : 'rsa-v1_5-sha256');
			res = await send(retry);
			if (res.ok && !res.redirected && retry) {
				this.algorithms.set(cacheKey, typeof retry === 'string' ? retry : retry.algorithm);
			}
		} else if (res.ok && challenge && !challenge.input[1].has('nonce') && !challenge.input[1].has('keyid')) {
			this.algorithms.set(cacheKey, challenge.algorithm);
		}
		if (!res.ok) {
			discardResponseBody(res);
			throw new StatusError(`${res.status} ${res.statusText}`, res.status, res.statusText);
		}
		return res;
	}

	@bindThis
	public async signedPost(user: { id: MiUser['id'] }, url: string, body: string, digest?: string): Promise<void> {
		const key = await this.getPrivateKey(user);
		const request = ApRequestCreator.createPost({
			url,
			body,
			digest,
			additionalHeaders: {
				'User-Agent': this.config.userAgent,
			},
		});

		const res = await this.sendSigned(request, key, body);
		discardResponseBody(res);
	}

	/**
	 * Get AP object with http-signature
	 * @param user http-signature user
	 * @param url URL to fetch
	 */
	@bindThis
	public async signedGet(url: string, user: { id: MiUser['id'] }, allowSoftfail: FetchAllowSoftFailMask = FetchAllowSoftFailMask.Strict, followAlternate?: boolean): Promise<unknown> {
		const _followAlternate = followAlternate ?? true;
		const key = await this.getPrivateKey(user);

		const request = ApRequestCreator.createGet({ url, additionalHeaders: {} });
		const res = await this.sendSigned(request, key);

		//#region リクエスト先がhtmlかつactivity+jsonへのalternate linkタグがあるとき
		const contentType = res.headers.get('content-type');

		if (
			res.ok &&
			(contentType ?? '').split(';')[0].trimEnd().toLowerCase() === 'text/html' &&
			_followAlternate === true
		) {
			const html = await res.text();

			try {
				const document = parseUntrustedHtml(html);

				const alternate = document.querySelector('head > link[rel="alternate"][type="application/activity+json"]');
				if (alternate) {
					const href = alternate.getAttribute('href');
					if (href && this.utilityService.punyHost(url) === this.utilityService.punyHost(href)) {
						return await this.signedGet(href, user, allowSoftfail, false);
					}
				}
			} catch (_) {
				// something went wrong parsing the HTML, ignore the whole thing
			}
		}
		//#endregion

		try {
			validateContentTypeSetAsActivityPub(res);
		} catch (error) {
			discardResponseBody(res);
			throw error;
		}
		const finalUrl = res.url; // redirects may have been involved
		const activity = await res.json() as IObject;

		assertActivityMatchesUrl(url, activity, finalUrl, allowSoftfail);

		return activity;
	}
}
