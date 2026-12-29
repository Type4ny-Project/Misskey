/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { URL } from 'node:url';
import { Inject, Injectable } from '@nestjs/common';
import chalk from 'chalk';
import { AbortError, FetchError } from 'node-fetch';
import { IsNull } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { UsersRepository } from '@/models/_.js';
import type { MiLocalUser, MiRemoteUser } from '@/models/User.js';
import type { Config } from '@/config.js';
import type Logger from '@/logger.js';
import { UtilityService } from '@/core/UtilityService.js';
import { ILink, WebfingerService } from '@/core/WebfingerService.js';
import { RemoteLoggerService } from '@/core/RemoteLoggerService.js';
import { ApDbResolverService } from '@/core/activitypub/ApDbResolverService.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { bindThis } from '@/decorators.js';
import { StatusError } from '@/misc/status-error.js';

export class WebfingerLookupError extends Error {
	constructor(public readonly reason: 'not-found' | 'dns' | 'upstream' | 'internal', cause: unknown) {
		super(`Failed to WebFinger: ${reason}`, { cause });
		this.name = 'WebfingerLookupError';
	}
}

@Injectable()
export class RemoteUserResolveService {
	private logger: Logger;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		private utilityService: UtilityService,
		private webfingerService: WebfingerService,
		private remoteLoggerService: RemoteLoggerService,
		private apDbResolverService: ApDbResolverService,
		private apPersonService: ApPersonService,
	) {
		this.logger = this.remoteLoggerService.logger.createSubLogger('resolve-user');
	}

	@bindThis
	public async resolveUser(username: string, host: string | null): Promise<MiLocalUser | MiRemoteUser> {
		const usernameLower = username.toLowerCase();

		if (host == null) {
			this.logger.info(`return local user: ${usernameLower}`);
			return await this.usersRepository.findOneBy({ usernameLower, host: IsNull() }).then(u => {
				if (u == null) {
					throw new Error('user not found');
				} else {
					return u;
				}
			}) as MiLocalUser;
		}

		host = this.utilityService.toPuny(host);

		if (host === this.utilityService.toPuny(this.config.host)) {
			this.logger.info(`return local user: ${usernameLower}`);
			return await this.usersRepository.findOneBy({ usernameLower, host: IsNull() }).then(u => {
				if (u == null) {
					throw new Error('user not found');
				} else {
					return u;
				}
			}) as MiLocalUser;
		}

		const user = await this.usersRepository.findOneBy({ usernameLower, host }) as MiRemoteUser | null;

		const acctLower = `${usernameLower}@${host}`;

		if (user == null) {
			const self = await this.resolveSelf(acctLower);

			if (this.utilityService.isUriLocal(self.href)) {
				const local = this.apDbResolverService.parseUri(self.href);
				if (local.local && local.type === 'users') {
					// the LR points to local
					return (await this.apDbResolverService
						.getUserFromApId(self.href)
						.then((u) => {
							if (u == null) {
								throw new Error('local user not found');
							} else {
								return u;
							}
						})) as MiLocalUser;
				}
			}

			this.logger.succ(`return new remote user: ${chalk.magenta(acctLower)}`);
			return await this.apPersonService.createPerson(self.href);
		}

		// ユーザー情報が古い場合は、WebFingerからやりなおして返す
		if (user.lastFetchedAt == null || Date.now() - user.lastFetchedAt.getTime() > 1000 * 60 * 60 * 24) {
			// 繋がらないインスタンスに何回も試行するのを防ぐ, 後続の同様処理の連続試行を防ぐ ため 試行前にも更新する
			await this.usersRepository.update(user.id, {
				lastFetchedAt: new Date(),
			});

			try {
				return await this.resyncUser(user, username, usernameLower, host, acctLower);
			} catch (err) {
				// 既に登録済みのユーザーなので、一時的な通信失敗などで再同期できなくても手元の情報を返す
				this.logger.warn(`failed to resync ${acctLower}, returning existing remote user: ${err}`);
				const latest = await this.usersRepository.findOneBy({ id: user.id }) as MiRemoteUser | null;
				return latest ?? user;
			}
		}

		this.logger.info(`return existing remote user: ${acctLower}`);
		return user;
	}

	@bindThis
	private async resyncUser(user: MiRemoteUser, username: string, usernameLower: string, host: string, acctLower: string): Promise<MiLocalUser | MiRemoteUser> {
		this.logger.info(`try resync: ${acctLower}`);
		const self = await this.resolveSelf(acctLower);

		if (user.uri !== self.href) {
			// if uri mismatch, Fix (user@host <=> AP's Person id(RemoteUser.uri)) mapping.
			this.logger.info(`uri missmatch: ${acctLower}`);
			this.logger.info(`recovery missmatch uri for (username=${username}, host=${host}) from ${user.uri} to ${self.href}`);

			// validate uri
			const uri = new URL(self.href);
			if (uri.hostname !== host) {
				throw new Error('Invalid uri');
			}

			await this.usersRepository.update({
				usernameLower,
				host: host,
			}, {
				uri: self.href,
			});
		} else {
			this.logger.info(`uri is fine: ${acctLower}`);
		}

		await this.apPersonService.updatePerson(self.href);

		this.logger.info(`return resynced remote user: ${acctLower}`);
		return await this.usersRepository.findOneBy({ uri: self.href }).then(u => {
			if (u == null) {
				throw new Error('user not found');
			} else {
				return u as MiLocalUser | MiRemoteUser;
			}
		});
	}

	@bindThis
	private async resolveSelf(acctLower: string): Promise<ILink> {
		this.logger.info(`WebFinger for ${chalk.yellow(acctLower)}`);
		const finger = await this.webfingerService.webfinger(acctLower).catch((err: unknown) => {
			// 「該当なし」は WebFinger 自身の応答に限定する。別の処理の 404 や
			// 応答本文の文字列からは、アカウントが存在しないとは判定できない。
			if (err instanceof StatusError && (err.statusCode === 404 || err.statusCode === 410)) {
				throw new WebfingerLookupError('not-found', err);
			}
			if (err instanceof Error && 'code' in err && (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN')) {
				throw new WebfingerLookupError('dns', err);
			}
			if (err instanceof StatusError || err instanceof FetchError || err instanceof AbortError || err instanceof SyntaxError) {
				throw new WebfingerLookupError('upstream', err);
			}
			// 実装の不具合など、通信障害と判断できない例外は呼び出し元で扱う。
			throw new WebfingerLookupError('internal', err);
		});
		const self = Array.isArray(finger?.links)
			? finger.links.find(link => typeof link?.rel === 'string' && link.rel.toLowerCase() === 'self')
			: undefined;
		if (typeof self?.href !== 'string' || !self.href) {
			throw new WebfingerLookupError('upstream', new Error('self link not found'));
		}
		return self;
	}
}
