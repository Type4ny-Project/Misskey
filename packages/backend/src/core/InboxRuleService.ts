/*
 * SPDX-FileCopyrightText: Type4ny-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { randomUUID } from 'node:crypto';
import * as Redis from 'ioredis';
import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { bindThis } from '@/decorators.js';
import type { MiRemoteUser } from '@/models/User.js';
import { IdService } from '@/core/IdService.js';
import { isAnnounce, isCreate, isFollow, isLike, isNote, isPost } from '@/core/activitypub/type.js';
import type { IObject } from '@/core/activitypub/type.js';
import type { InboxRuleRepository, MiInboxRule, MiInstance } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { UtilityService } from '@/core/UtilityService.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import type { InboxRuleCondFormulaValue } from '@/models/InboxRule.js';
import { ApMentionService } from '@/core/activitypub/models/ApMentionService.js';
import type { MiMeta } from '@/models/Meta.js';
import { MemorySingleCache } from '@/misc/cache.js';
import type { GlobalEvents } from '@/core/GlobalEventService.js';

type FollowRequestCounts = { user: number; server: number };

@Injectable()
export class InboxRuleService implements OnApplicationShutdown {
	private rulesCache: MemorySingleCache<MiInboxRule[]>;

	constructor(
		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		@Inject(DI.inboxRuleRepository)
		private inboxRuleRepository: InboxRuleRepository,

		@Inject(DI.meta)
		private meta: MiMeta,

		private idService: IdService,
		private utilityService: UtilityService,
		private federatedInstanceService: FederatedInstanceService,
		private apMentionService: ApMentionService,
	) {
		this.rulesCache = new MemorySingleCache<MiInboxRule[]>(1000 * 60 * 5); // 5m (invalidated via inboxRulesUpdated internal event)
		this.redisForSub.on?.('message', this.onMessage);
	}

	@bindThis
	private onMessage(_: string, data: string): void {
		const obj = JSON.parse(data);

		if (obj.channel === 'internal') {
			const { type } = obj.message as GlobalEvents['internal']['payload'];
			if (type === 'inboxRulesUpdated') {
				this.rulesCache.delete();
			}
		}
	}

	@bindThis
	public invalidateRulesCache(): void {
		this.rulesCache.delete();
	}

	@bindThis
	public async getRules(): Promise<MiInboxRule[]> {
		return await this.rulesCache.fetch(() => this.inboxRuleRepository.find());
	}

	@bindThis
	async recordFollowRequest(user: MiRemoteUser, receiptId: string = randomUUID(), receivedAt = Date.now()): Promise<FollowRequestCounts> {
		const now = Date.now();
		const keys = [
			`inboxFollowRequests:user:${user.id}`,
			`inboxFollowRequests:server:${this.utilityService.toPuny(user.host)}`,
		];
		const transaction = this.redisClient.multi();
		for (const key of keys) {
			transaction.zadd(key, 'NX', receivedAt, receiptId);
			transaction.zremrangebyscore(key, '-inf', now - 60 * 60 * 1000);
			transaction.zcard(key);
			transaction.expire(key, 60 * 60);
		}
		const results = (await transaction.exec())!;
		for (const [error] of results) {
			if (error) throw error;
		}
		return { user: results[2][1] as number, server: results[6][1] as number };
	}

	@bindThis
	async evalCond(activity: IObject, user: MiRemoteUser, value: InboxRuleCondFormulaValue, followRequestCounts?: FollowRequestCounts, resolveObject?: (object: string | IObject) => Promise<IObject>): Promise<boolean> {
		const object = isCreate(activity) && typeof activity.object !== 'string' ? activity.object : activity;
		let instancePromise: Promise<MiInstance | null> | undefined;
		const getInstance = () => (instancePromise ??= this.federatedInstanceService.fetch(user.host));
		return await this.evalCondNode(activity, object, user, value, getInstance, followRequestCounts, resolveObject);
	}

	private async evalCondNode(
		activity: IObject,
		object: IObject,
		user: MiRemoteUser,
		value: InboxRuleCondFormulaValue,
		getInstance: () => Promise<MiInstance | null>,
		followRequestCounts?: FollowRequestCounts,
		resolveObject?: (object: string | IObject) => Promise<IObject>,
	): Promise<boolean> {
		try {
			switch (value.type) {
				case 'and': {
					for (const v of value.values) {
						if (!(await this.evalCondNode(activity, object, user, v, getInstance, followRequestCounts, resolveObject))) {
							return false;
						}
					}
					return true;
				}
				case 'or': {
					for (const v of value.values) {
						if (await this.evalCondNode(activity, object, user, v, getInstance, followRequestCounts, resolveObject)) {
							return true;
						}
					}
					return false;
				}
				case 'not': {
					return !(await this.evalCondNode(activity, object, user, value.value, getInstance, followRequestCounts, resolveObject));
				}
				// サスペンド済みユーザである
				case 'isSuspended': {
					return user.isSuspended;
				}
				// 鍵アカウントユーザである
				case 'isLocked': {
					return user.isLocked;
				}
				// botユーザである
				case 'isBot': {
					return user.isBot;
				}
				// 猫である
				case 'isCat': {
					return user.isCat;
				}
				// ユーザが作成されてから指定期間経過した
				case 'createdLessThan': {
					return this.idService.parse(user.id).date.getTime() > (Date.now() - (value.sec * 1000));
				}
				// ユーザが作成されてから指定期間経っていない
				case 'createdMoreThan': {
					return this.idService.parse(user.id).date.getTime() < (Date.now() - (value.sec * 1000));
				}
				// フォロワー数が指定値以下
				case 'followersLessThanOrEq': {
					return user.followersCount <= value.value;
				}
				// フォロワー数が指定値以上
				case 'followersMoreThanOrEq': {
					return user.followersCount >= value.value;
				}
				// フォロー数が指定値以下
				case 'followingLessThanOrEq': {
					return user.followingCount <= value.value;
				}
				// フォロー数が指定値以上
				case 'followingMoreThanOrEq': {
					return user.followingCount >= value.value;
				}
				// ノート数が指定値以下
				case 'notesLessThanOrEq': {
					return user.notesCount <= value.value;
				}
				// ノート数が指定値以上
				case 'notesMoreThanOrEq': {
					return user.notesCount >= value.value;
				}
				// メンション数が指定値以上
				case 'maxMentionsMoreThanOrEq': {
					if (isNote(object)) {
						return object.tag
							? [object.tag].flat().filter(t => t.type === 'Mention').length >= value.value
							: false;
					}
					return false;
				}
				// 添付ファイル数が指定値以上
				case 'attachmentFileMoreThanOrEq': {
					if (isNote(object)) {
						return object.attachment?.length ? object.attachment.length >= value.value : false;
					}
					return false;
				}
				case 'userFollowRequestsLastHourMoreThanOrEq': {
					return isFollow(activity) && followRequestCounts != null && followRequestCounts.user >= value.value;
				}
				case 'serverFollowRequestsLastHourMoreThanOrEq': {
					return isFollow(activity) && followRequestCounts != null && followRequestCounts.server >= value.value;
				}
				case 'thisActivityIsFollow': {
					return isFollow(activity);
				}
				case 'thisActivityIsReaction': {
					return isLike(activity);
				}
				case 'thisActivityIsRenote': {
					return isAnnounce(activity);
				}
				case 'thisActivityIsReply': {
					const note = isCreate(activity) && typeof activity.object === 'string' && resolveObject
						? await resolveObject(activity.object)
						: object;
					return isPost(note) && note.inReplyTo != null;
				}
				case 'thisActivityIsNote': {
					return isNote(object);
				}
				// 指定されたワードが含まれている
				case 'isIncludeThisWord': {
					if (isNote(object)) {
						return this.utilityService.isKeyWordIncluded(typeof object.content === 'string' ? object.content : '', [value.value]);
					}
					return false;
				}
				// 指定されたサーバーホスト
				case 'serverHost': {
					// eslint-disable-next-line eqeqeq
					return user.host == value.value;
				}
				// 指定されたサーバーソフトウェア
				case 'serverSoftware': {
					const instance = await getInstance();
					return instance != null && instance.softwareName === value.value;
				}
				// サーバーサイレンスされている
				case 'serverIsSilenced': {
					return this.utilityService.isSilencedHost(this.meta.silencedHosts, this.utilityService.toPuny(user.host));
				}
				// このサーバーのユーザーからフォローされているユーザーの数が～以下
				case 'serverPubLessThanOrEq': {
					const instance = await getInstance();
					return instance != null && instance.followersCount <= value.value;
				}
				// このサーバーのユーザーからフォローされているユーザーの数が～以上
				case 'serverPubMoreThanOrEq': {
					const instance = await getInstance();
					return instance != null && instance.followersCount >= value.value;
				}
				// このサーバーのユーザーをフォローしているユーザーの数が～以下
				case 'serverSubLessThanOrEq': {
					const instance = await getInstance();
					return instance != null && instance.followingCount <= value.value;
				}
				// このサーバーのユーザーをフォローしているユーザーの数が～以上
				case 'serverSubMoreThanOrEq': {
					const instance = await getInstance();
					return instance != null && instance.followingCount >= value.value;
				}

				default:
					return false;
			}
		} catch (err) {
			// TODO: log error
			return false;
		}
	}

	@bindThis
	public dispose(): void {
		this.redisForSub.off?.('message', this.onMessage);
	}

	@bindThis
	public onApplicationShutdown(): void {
		this.dispose();
	}
}
