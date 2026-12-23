/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import _Ajv from 'ajv';
import { ModuleRef } from '@nestjs/core';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { Packed } from '@/misc/json-schema.js';
import type { Promiseable } from '@/misc/prelude/await-all.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import { USER_ACTIVE_THRESHOLD, USER_ONLINE_THRESHOLD } from '@/const.js';
import type { MiLocalUser, MiPartialLocalUser, MiPartialRemoteUser, MiRemoteUser, MiUser } from '@/models/User.js';
import {
	birthdaySchema,
	descriptionSchema,
	localUsernameSchema,
	locationSchema,
	nameSchema,
	passwordSchema,
} from '@/models/User.js';
import type {
	BlockingsRepository,
	FollowingsRepository,
	FollowRequestsRepository,
	MiFollowing,
	MiMeta,
	MiUserNotePining,
	MiUserProfile,
	MutingsRepository,
	RenoteMutingsRepository,
	UserMemoRepository,
	UserNotePiningsRepository,
	UserProfilesRepository,
	UserSecurityKeysRepository,
	UsersRepository,
} from '@/models/_.js';
import { bindThis } from '@/decorators.js';
import { RoleService } from '@/core/RoleService.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { IdService } from '@/core/IdService.js';
import type { AnnouncementEntityService } from '@/core/entities/AnnouncementEntityService.js';
import type { AnnouncementService } from '@/core/AnnouncementService.js';
import type { CustomEmojiService } from '@/core/CustomEmojiService.js';
import type { AccountMoveService } from '@/core/AccountMoveService.js';
import { AvatarDecorationService } from '@/core/AvatarDecorationService.js';
import { ChatService } from '@/core/ChatService.js';
import type { OnModuleInit } from '@nestjs/common';
import type { NoteEntityService } from './NoteEntityService.js';
import type { PageEntityService } from './PageEntityService.js';
import { toArray } from '@/misc/prelude/array.js';

const Ajv = _Ajv.default;
const ajv = new Ajv();

function isLocalUser(user: MiUser): user is MiLocalUser;
function isLocalUser<T extends { host: MiUser['host'] }>(user: T): user is (T & { host: null; });

function isLocalUser(user: MiUser | { host: MiUser['host'] }): boolean {
	return user.host == null;
}

function isRemoteUser(user: MiUser): user is MiRemoteUser;
function isRemoteUser<T extends { host: MiUser['host'] }>(user: T): user is (T & { host: string; });

function isRemoteUser(user: MiUser | { host: MiUser['host'] }): boolean {
	return !isLocalUser(user);
}

export type UserRelation = {
	id: MiUser['id']
	following: MiFollowing | null,
	isFollowing: boolean
	isFollowed: boolean
	hasPendingFollowRequestFromYou: boolean
	hasPendingFollowRequestToYou: boolean
	isBlocking: boolean
	isBlocked: boolean
	isMuted: boolean
	isRenoteMuted: boolean
};

@Injectable()
export class UserEntityService implements OnModuleInit {
	private apPersonService: ApPersonService;
	private noteEntityService: NoteEntityService;
	private pageEntityService: PageEntityService;
	private customEmojiService: CustomEmojiService;
	private announcementService: AnnouncementService;
	private announcementEntityService: AnnouncementEntityService;
	private roleService: RoleService;
	private federatedInstanceService: FederatedInstanceService;
	private idService: IdService;
	private avatarDecorationService: AvatarDecorationService;
	private chatService: ChatService;
	private accountMoveService: AccountMoveService;

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.userSecurityKeysRepository)
		private userSecurityKeysRepository: UserSecurityKeysRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.followRequestsRepository)
		private followRequestsRepository: FollowRequestsRepository,

		@Inject(DI.blockingsRepository)
		private blockingsRepository: BlockingsRepository,

		@Inject(DI.mutingsRepository)
		private mutingsRepository: MutingsRepository,

		@Inject(DI.renoteMutingsRepository)
		private renoteMutingsRepository: RenoteMutingsRepository,

		@Inject(DI.userNotePiningsRepository)
		private userNotePiningsRepository: UserNotePiningsRepository,

		@Inject(DI.userProfilesRepository)
		private userProfilesRepository: UserProfilesRepository,

		@Inject(DI.userMemosRepository)
		private userMemosRepository: UserMemoRepository,
	) {
	}

	onModuleInit() {
		this.apPersonService = this.moduleRef.get('ApPersonService');
		this.noteEntityService = this.moduleRef.get('NoteEntityService');
		this.pageEntityService = this.moduleRef.get('PageEntityService');
		this.customEmojiService = this.moduleRef.get('CustomEmojiService');
		this.announcementService = this.moduleRef.get('AnnouncementService');
		this.announcementEntityService = this.moduleRef.get('AnnouncementEntityService');
		this.roleService = this.moduleRef.get('RoleService');
		this.federatedInstanceService = this.moduleRef.get('FederatedInstanceService');
		this.idService = this.moduleRef.get('IdService');
		this.avatarDecorationService = this.moduleRef.get('AvatarDecorationService');
		this.chatService = this.moduleRef.get('ChatService');
		this.accountMoveService = this.moduleRef.get('AccountMoveService');
	}

	//#region Validators
	public validateLocalUsername = ajv.compile(localUsernameSchema);
	public validatePassword = ajv.compile(passwordSchema);
	public validateName = ajv.compile(nameSchema);
	public validateDescription = ajv.compile(descriptionSchema);
	public validateLocation = ajv.compile(locationSchema);
	public validateBirthday = ajv.compile(birthdaySchema);
	//#endregion

	public isLocalUser = isLocalUser;
	public isRemoteUser = isRemoteUser;

	/**
	 * followee に新しくフォローリクエストを送れるかどうか
	 * @param followee フォローされる側
	 * @param isFollowedByFollowee followee がフォローする側をフォローしているかどうか
	 */
	@bindThis
	public canSendFollowRequest(
		followee: Pick<MiUser, 'isLocked' | 'followRequestsOnlyFromFollowing'>,
		isFollowedByFollowee: boolean,
	): boolean {
		if (!followee.isLocked || !followee.followRequestsOnlyFromFollowing) return true;
		return isFollowedByFollowee;
	}

	/**
	 * follower が followee に新しくフォローリクエストを送れるかどうか
	 * 移行前のアカウントが followee にフォローを承認されていれば、移行後のアカウントからのフォローは自動承認されるので送れるものとする
	 */
	@bindThis
	public async resolveCanSendFollowRequest(
		followerId: MiUser['id'],
		followee: MiUser,
		isFollowedByFollowee: boolean,
	): Promise<boolean> {
		if (this.canSendFollowRequest(followee, isFollowedByFollowee)) return true;

		const follower = await this.usersRepository.findOneBy({ id: followerId });
		if (follower == null || follower.alsoKnownAs == null || follower.alsoKnownAs.length === 0) return false;

		const oldAccount = await this.accountMoveService.validateAlsoKnownAs(
			follower as MiLocalUser | MiRemoteUser,
			(_, src) => this.followingsRepository.exists({
				where: {
					followeeId: followee.id,
					followerId: src.id,
				},
			}),
			true,
		);
		return oldAccount != null;
	}

	/**
	 * packMany 用: follower が各 followee に新しくフォローリクエストを送れるかどうかを一括で解決する
	 * 対象ユーザーごとに usersRepository や validateAlsoKnownAs を繰り返し呼ばない
	 */
	@bindThis
	private async resolveCanSendFollowRequestMap(
		followerId: MiUser['id'],
		followees: MiUser[],
		relations: Map<MiUser['id'], UserRelation>,
	): Promise<Map<MiUser['id'], boolean>> {
		const result = new Map<MiUser['id'], boolean>();
		const candidates: MiUser[] = [];
		for (const followee of followees) {
			if (followee.id === followerId) continue;
			const relation = relations.get(followee.id);
			if (relation == null) continue;

			const canSend = this.canSendFollowRequest(followee, relation.isFollowed);
			result.set(followee.id, canSend);
			if (!canSend) candidates.push(followee);
		}
		if (candidates.length === 0) return result;

		const follower = await this.usersRepository.findOneBy({ id: followerId });
		if (follower == null || follower.alsoKnownAs == null || follower.alsoKnownAs.length === 0) {
			for (const followee of candidates) result.set(followee.id, false);
			return result;
		}

		const candidateIds = candidates.map(followee => followee.id);
		const followedByOldAccount = new Set<MiUser['id']>();
		await this.accountMoveService.validateAlsoKnownAs(
			follower as MiLocalUser | MiRemoteUser,
			async (_, src) => {
				const followings = await this.followingsRepository.findBy({
					followerId: src.id,
					followeeId: In(candidateIds),
				});
				for (const following of followings) followedByOldAccount.add(following.followeeId);
				return false;
			},
			false,
		);
		for (const followee of candidates) {
			result.set(followee.id, followedByOldAccount.has(followee.id));
		}
		return result;
	}

	@bindThis
	public async getRelation(me: MiUser['id'], target: MiUser['id']): Promise<UserRelation> {
		const relations = await this.getRelations(me, [target]);
		return relations.get(target)!;
	}

	@bindThis
	public async getRelations(me: MiUser['id'], targets: MiUser['id'][]): Promise<Map<MiUser['id'], UserRelation>> {
		if (targets.length === 0) return new Map();

		const uniqueTargets = [...new Set(targets)];
		const rows = await this.followingsRepository.manager.query<{
			id: MiUser['id'];
			following: MiFollowing | null;
			isFollowing: boolean;
			isFollowed: boolean;
			hasPendingFollowRequestFromYou: boolean;
			hasPendingFollowRequestToYou: boolean;
			isBlocking: boolean;
			isBlocked: boolean;
			isMuted: boolean;
			isRenoteMuted: boolean;
		}[]>(
			`SELECT
				t.id AS "id",
				CASE WHEN f."id" IS NULL THEN NULL ELSE row_to_json(f) END AS "following",
				(f."id" IS NOT NULL) AS "isFollowing",
				EXISTS(SELECT 1 FROM "following" WHERE "followerId" = t.id AND "followeeId" = $1) AS "isFollowed",
				EXISTS(SELECT 1 FROM "follow_request" WHERE "followerId" = $1 AND "followeeId" = t.id) AS "hasPendingFollowRequestFromYou",
				EXISTS(SELECT 1 FROM "follow_request" WHERE "followerId" = t.id AND "followeeId" = $1) AS "hasPendingFollowRequestToYou",
				EXISTS(SELECT 1 FROM "blocking" WHERE "blockerId" = $1 AND "blockeeId" = t.id) AS "isBlocking",
				EXISTS(SELECT 1 FROM "blocking" WHERE "blockerId" = t.id AND "blockeeId" = $1) AS "isBlocked",
				EXISTS(SELECT 1 FROM "muting" WHERE "muterId" = $1 AND "muteeId" = t.id) AS "isMuted",
				EXISTS(SELECT 1 FROM "renote_muting" WHERE "muterId" = $1 AND "muteeId" = t.id) AS "isRenoteMuted"
			FROM unnest($2::varchar[]) AS t(id)
			LEFT JOIN "following" f ON f."followerId" = $1 AND f."followeeId" = t.id`,
			[me, uniqueTargets],
		);

		const byId = new Map<MiUser['id'], UserRelation>();
		for (const row of rows) {
			byId.set(row.id, {
				id: row.id,
				following: row.following,
				isFollowing: Boolean(row.isFollowing),
				isFollowed: Boolean(row.isFollowed),
				hasPendingFollowRequestFromYou: Boolean(row.hasPendingFollowRequestFromYou),
				hasPendingFollowRequestToYou: Boolean(row.hasPendingFollowRequestToYou),
				isBlocking: Boolean(row.isBlocking),
				isBlocked: Boolean(row.isBlocked),
				isMuted: Boolean(row.isMuted),
				isRenoteMuted: Boolean(row.isRenoteMuted),
			});
		}

		return new Map(targets.map(target => [target, byId.get(target)!]));
	}

	@bindThis
	public async getHasUnreadAntenna(userId: MiUser['id']): Promise<boolean> {
		/*
		const myAntennas = (await this.antennaService.getAntennas()).filter(a => a.userId === userId);

		const isUnread = (myAntennas.length > 0 ? await this.antennaNotesRepository.exists({
			where: {
				antennaId: In(myAntennas.map(x => x.id)),
				read: false,
			},
		}) : false);

		return isUnread;
		*/
		return false; // TODO
	}

	@bindThis
	public async getNotificationsInfo(userId: MiUser['id']): Promise<{
		hasUnread: boolean;
		unreadCount: number;
	}> {
		const response = {
			hasUnread: false,
			unreadCount: 0,
		};

		const latestReadNotificationId = await this.redisClient.get(`latestReadNotification:${userId}`);

		if (!latestReadNotificationId) {
			response.unreadCount = await this.redisClient.xlen(`notificationTimeline:${userId}`);
		} else {
			const latestNotificationIdsRes = await this.redisClient.xrevrange(
				`notificationTimeline:${userId}`,
				'+',
				latestReadNotificationId,
			);

			response.unreadCount = (latestNotificationIdsRes.length - 1 >= 0) ? latestNotificationIdsRes.length - 1 : 0;
		}

		if (response.unreadCount > 0) {
			response.hasUnread = true;
		}

		return response;
	}

	@bindThis
	public async getHasPendingReceivedFollowRequest(userId: MiUser['id']): Promise<boolean> {
		const count = await this.followRequestsRepository.countBy({
			followeeId: userId,
		});

		return count > 0;
	}

	@bindThis
	public getOnlineStatus(user: MiUser): 'unknown' | 'online' | 'active' | 'offline' {
		if (user.hideOnlineStatus) return 'unknown';
		if (user.lastActiveDate == null) return 'unknown';
		const elapsed = Date.now() - user.lastActiveDate.getTime();
		return (
			elapsed < USER_ONLINE_THRESHOLD ? 'online' :
			elapsed < USER_ACTIVE_THRESHOLD ? 'active' :
			'offline'
		);
	}

	@bindThis
	public getIdenticonUrl(user: MiUser): string {
		if ((user.host == null || user.host === this.config.host) && user.username.includes('.') && this.meta.iconUrl) { // ローカルのシステムアカウントの場合
			return this.meta.iconUrl;
		} else {
			return `${this.config.url}/identicon/${user.username.toLowerCase()}@${user.host ?? this.config.host}`;
		}
	}

	@bindThis
	public getUserUri(user: MiLocalUser | MiPartialLocalUser | MiRemoteUser | MiPartialRemoteUser): string {
		return this.isRemoteUser(user)
			? user.uri : this.genLocalUserUri(user.id);
	}

	@bindThis
	public genLocalUserUri(userId: string): string {
		return `${this.config.url}/users/${userId}`;
	}

	public async pack<S extends 'MeDetailed' | 'UserDetailedNotMe' | 'UserDetailed' | 'UserLite' = 'UserLite'>(
		src: MiUser['id'] | MiUser,
		me?: { id: MiUser['id']; } | null | undefined,
		options?: {
			schema?: S,
			includeSecrets?: boolean,
			userProfile?: MiUserProfile,
			userRelations?: Map<MiUser['id'], UserRelation>,
			canSendFollowRequestMap?: Map<MiUser['id'], boolean>,
			userMemos?: Map<MiUser['id'], string | null>,
			pinNotes?: Map<MiUser['id'], MiUserNotePining[]>,
		},
	): Promise<Packed<S>> {
		const opts = Object.assign({
			schema: 'UserLite',
			includeSecrets: false,
		}, options);

		const user = typeof src === 'object' ? src : await this.usersRepository.findOneByOrFail({ id: src });

		const isDetailed = opts.schema !== 'UserLite';
		const meId = me ? me.id : null;
		const isMe = meId === user.id;
		const showBadgeRoles = this.meta.showRoleBadgesOfRemoteUsers || user.host == null;
		// UserLite で閲覧者の権限が必要なのは非公開バッジの表示判定だけ。
		const needsModeratorCheck = isDetailed || showBadgeRoles;

		// 互いに依存しない取得は直列にせず並べて待つ (DBが遠いと往復数がそのまま応答時間になる)
		const [
			meIsModerator,
			profile,
			relation,
			memo,
			pins,
			unreadAnnouncements,
			notificationsInfo,
			userRoles,
			hasUnreadChatMessages,
			hasPendingReceivedFollowRequest,
		] = await Promise.all([
			needsModeratorCheck && me && !isMe ? this.roleService.isModerator(me as MiUser) : Promise.resolve(false),
			isDetailed
				? (opts.userProfile != null ? Promise.resolve(opts.userProfile) : this.userProfilesRepository.findOneByOrFail({ userId: user.id }))
				: Promise.resolve(null),
			meId && !isMe && isDetailed
				? (opts.userRelations ? Promise.resolve(opts.userRelations.get(user.id) ?? null) : this.getRelation(meId, user.id))
				: Promise.resolve(null),
			(async (): Promise<string | null> => {
				if (!(isDetailed && meId)) return null;
				if (opts.userMemos) return opts.userMemos.get(user.id) ?? null;
				return await this.userMemosRepository.findOneBy({ userId: meId, targetUserId: user.id })
					.then(row => row?.memo ?? null);
			})(),
			(async (): Promise<MiUserNotePining[]> => {
				if (!isDetailed) return [];
				if (opts.pinNotes) return opts.pinNotes.get(user.id) ?? [];
				return await this.userNotePiningsRepository.createQueryBuilder('pin')
					.where('pin.userId = :userId', { userId: user.id })
					.innerJoinAndSelect('pin.note', 'note')
					.orderBy('pin.id', 'DESC')
					.getMany();
			})(),
			isMe && isDetailed
				? this.announcementService.getUnreadAnnouncements(user).then(announcements => this.announcementEntityService.packMany(announcements, user))
				: Promise.resolve(null),
			isMe && isDetailed ? this.getNotificationsInfo(user.id) : Promise.resolve(null),
			isDetailed ? this.roleService.getUserRoles(user.id) : Promise.resolve(null),
			isMe && isDetailed ? this.chatService.hasUnreadMessages(user.id) : Promise.resolve(undefined),
			isMe && isDetailed ? this.getHasPendingReceivedFollowRequest(user.id) : Promise.resolve(undefined),
		]);

		const iAmModerator = isMe && needsModeratorCheck
			? (userRoles != null
				? await this.roleService.isModeratorWithRoles(user, userRoles)
				: await this.roleService.isModerator(user))
			: meIsModerator;

		const followingCount = profile == null ? null :
			(profile.followingVisibility === 'public') || isMe || iAmModerator ? user.followingCount :
			(profile.followingVisibility === 'followers') && (relation && relation.isFollowing) ? user.followingCount :
			null;

		const followersCount = profile == null ? null :
			(profile.followersVisibility === 'public') || isMe || iAmModerator ? user.followersCount :
			(profile.followersVisibility === 'followers') && (relation && relation.isFollowing) ? user.followersCount :
			null;

		const points = profile == null ? null :
			(profile.pointsVisibility === 'public') || isMe || iAmModerator ? user.points :
			(profile.pointsVisibility === 'followers') && (relation && relation.isFollowing) ? user.points :
			null;

		const userPolicies = userRoles != null ? this.roleService.computePoliciesFromRoles(userRoles) : null;
		const isModerator = isMe && isDetailed ? iAmModerator : undefined;
		const isAdmin = isMe && isDetailed ? this.roleService.isAdministratorWithRoles(user, userRoles!) : undefined;

		const securityKeysListPromise = opts.includeSecrets
			? (profile!.twoFactorEnabled
				? this.userSecurityKeysRepository.find({
					where: {
						userId: user.id,
					},
					select: {
						id: true,
						name: true,
						lastUsed: true,
					},
				})
				: Promise.resolve([]))
			: undefined;

		// TODO: 例えば avatarUrl: true など間違った型を設定しても型エラーにならないのをどうにかする(ジェネリクス使わない方法で実装するしかなさそう？)
		const packed = {
			id: user.id,
			name: user.name,
			username: user.username,
			host: user.host,
			avatarUrl: (user.avatarId == null ? null : user.avatarUrl) ?? this.getIdenticonUrl(user),
			avatarBlurhash: (user.avatarId == null ? null : user.avatarBlurhash),
			avatarDecorations: user.avatarDecorations.length > 0 ? this.avatarDecorationService.getAll().then(decorations => user.avatarDecorations.filter(ud => decorations.some(d => d.id === ud.id)).map(ud => ({
				id: ud.id,
				angle: ud.angle || undefined,
				flipH: ud.flipH || undefined,
				offsetX: ud.offsetX || undefined,
				offsetY: ud.offsetY || undefined,
				url: decorations.find(d => d.id === ud.id)!.url,
			}))) : [],
			isBot: user.isBot,
			isCat: user.isCat,
			requireSigninToViewContents: user.requireSigninToViewContents === false ? undefined : true,
			// FIXME https://github.com/Type4ny-Project/Misskey/issues/1
			makeNotesFollowersOnlyBefore: user.makeNotesFollowersOnlyBefore ?? undefined,
			makeNotesHiddenBefore: user.makeNotesHiddenBefore ?? undefined,
			instance: user.host ? this.federatedInstanceService.federatedInstanceCache.fetch(user.host).then(instance => instance ? {
				name: instance.name,
				softwareName: instance.softwareName,
				softwareVersion: instance.softwareVersion,
				iconUrl: instance.iconUrl,
				faviconUrl: instance.faviconUrl,
				themeColor: instance.themeColor,
			} : undefined) : undefined,
			emojis: this.customEmojiService.populateEmojis(user.emojis, user.host),
			onlineStatus: this.getOnlineStatus(user),
			// パフォーマンス上の理由で、明示的に設定しない場合はローカルユーザーのみ取得
			badgeRoles: showBadgeRoles
				? (userRoles != null
					? userRoles
						.filter((r) => r.asBadge && (r.isPublic || iAmModerator))
						.sort((a, b) => b.displayOrder - a.displayOrder)
						.map((r) => ({
							name: r.name,
							iconUrl: r.iconUrl,
							displayOrder: r.displayOrder,
						}))
					: this.roleService.getUserBadgeRoles(user.id).then((rs) => rs
						.filter((r) => r.isPublic || iAmModerator)
						.sort((a, b) => b.displayOrder - a.displayOrder)
						.map((r) => ({
							name: r.name,
							iconUrl: r.iconUrl,
							displayOrder: r.displayOrder,
						})),
					))
				: undefined,

			...(isDetailed ? {
				url: profile!.url,
				uri: user.uri,
				movedTo: user.movedToUri ? this.apPersonService.resolvePerson(user.movedToUri).then(user => user.id).catch(() => null) : null,
				alsoKnownAs: user.alsoKnownAs ?
					Promise.all(toArray(user.alsoKnownAs).map(uri => this.apPersonService.fetchPerson(uri).then(user => user?.id).catch(() => null)))
				.then(xs => xs.length === 0 ? null : xs.filter(x => x != null))
				: null,
				createdAt: this.idService.parse(user.id).date.toISOString(),
				updatedAt: user.updatedAt ? user.updatedAt.toISOString() : null,
				lastFetchedAt: user.lastFetchedAt ? user.lastFetchedAt.toISOString() : null,
				bannerUrl: user.bannerId == null ? null : user.bannerUrl,
				bannerBlurhash: user.bannerId == null ? null : user.bannerBlurhash,
				isLocked: user.isLocked,
				followRequestsOnlyFromFollowing: user.followRequestsOnlyFromFollowing,
				isSilenced: !userPolicies!.canPublicNote,
				isSuspended: user.isSuspended,
				description: profile!.description,
				location: profile!.location,
				birthday: profile!.birthday,
				lang: profile!.lang,
				fields: profile!.fields,
				verifiedLinks: profile!.verifiedLinks,
				followersCount: followersCount ?? 0,
				followingCount: followingCount ?? 0,
				notesCount: user.notesCount,
				pinnedNoteIds: pins.map(pin => pin.noteId),
				pinnedNotes: pins.length > 0
					? this.noteEntityService.packMany(pins.map(pin => pin.note!), me, {
						detail: true,
					})
					: [],
				pinnedPageId: profile!.pinnedPageId,
				pinnedPage: profile!.pinnedPageId ? this.pageEntityService.pack(profile!.pinnedPageId, me) : null,
				publicReactions: this.isLocalUser(user) ? profile!.publicReactions : false, // https://github.com/misskey-dev/misskey/issues/12964
				followersVisibility: profile!.followersVisibility,
				followingVisibility: profile!.followingVisibility,
				points: points,
				pointsVisibility: profile!.pointsVisibility,
				chatScope: user.chatScope,
				canChat: userPolicies!.chatAvailability === 'available',
				roles: userRoles!.filter(role => role.isPublic).sort((a, b) => b.displayOrder - a.displayOrder).map(role => ({
					id: role.id,
					name: role.name,
					color: role.color,
					iconUrl: role.iconUrl,
					description: role.description,
					isModerator: role.isModerator,
					isAdministrator: role.isAdministrator,
					displayOrder: role.displayOrder,
				})),
				memo: memo,
				moderationNote: iAmModerator ? (profile!.moderationNote ?? '') : undefined,
			} : {}),

			...(isDetailed && (isMe || iAmModerator) ? {
				twoFactorEnabled: profile!.twoFactorEnabled,
				usePasswordLessLogin: profile!.usePasswordLessLogin,
				securityKeys: profile!.twoFactorEnabled
					? (securityKeysListPromise != null
						? securityKeysListPromise.then(list => list.length >= 1)
						: this.userSecurityKeysRepository.countBy({ userId: user.id }).then(result => result >= 1))
					: false,
			} : {}),

			...(isDetailed && isMe ? {
				avatarId: user.avatarId,
				bannerId: user.bannerId,
				followedMessage: profile!.followedMessage,
				isModerator: isModerator,
				isAdmin: isAdmin,
				injectFeaturedNote: profile!.injectFeaturedNote,
				receiveAnnouncementEmail: profile!.receiveAnnouncementEmail,
				alwaysMarkNsfw: profile!.alwaysMarkNsfw,
				autoSensitive: profile!.autoSensitive,
				carefulBot: profile!.carefulBot,
				autoAcceptFollowed: profile!.autoAcceptFollowed,
				followApprovalLocalSeconds: profile!.followApprovalLocalSeconds,
				followApprovalRemoteSeconds: profile!.followApprovalRemoteSeconds,
				noCrawle: profile!.noCrawle,
				preventAiLearning: profile!.preventAiLearning,
				isExplorable: user.isExplorable,
				isDeleted: user.isDeleted,
				twoFactorBackupCodesStock: profile?.twoFactorBackupSecret?.length === 5 ? 'full' : (profile?.twoFactorBackupSecret?.length ?? 0) > 0 ? 'partial' : 'none',
				hideOnlineStatus: user.hideOnlineStatus,
				hasUnreadSpecifiedNotes: false, // 後方互換性のため
				hasUnreadMentions: false, // 後方互換性のため
				hasUnreadChatMessages,
				hasUnreadAnnouncement: unreadAnnouncements!.length > 0,
				unreadAnnouncements,
				hasUnreadAntenna: this.getHasUnreadAntenna(user.id),
				hasUnreadChannel: false, // 後方互換性のため
				hasUnreadNotification: notificationsInfo?.hasUnread, // 後方互換性のため
				hasPendingReceivedFollowRequest,
				unreadNotificationsCount: notificationsInfo?.unreadCount,
				mutedWords: profile!.mutedWords,
				hardMutedWords: profile!.hardMutedWords,
				mutedInstances: profile!.mutedInstances,
				mutingNotificationTypes: [], // 後方互換性のため
				notificationRecieveConfig: profile!.notificationRecieveConfig,
				emailNotificationTypes: profile!.emailNotificationTypes,
				achievements: profile!.achievements,
				loggedInDays: profile!.loggedInDates.length,
				policies: userPolicies!,
			} : {}),

			...(opts.includeSecrets ? {
				email: profile!.email,
				emailVerified: profile!.emailVerified,
				securityKeysList: securityKeysListPromise!,
			} : {}),

			...(relation ? {
				isFollowing: relation.isFollowing,
				isFollowed: relation.isFollowed,
				hasPendingFollowRequestFromYou: relation.hasPendingFollowRequestFromYou,
				hasPendingFollowRequestToYou: relation.hasPendingFollowRequestToYou,
				canSendFollowRequest: meId
					? (opts.canSendFollowRequestMap?.get(user.id) ?? this.resolveCanSendFollowRequest(meId, user, relation.isFollowed))
					: this.canSendFollowRequest(user, relation.isFollowed),
				isBlocking: relation.isBlocking,
				isBlocked: relation.isBlocked,
				isMuted: relation.isMuted,
				isRenoteMuted: relation.isRenoteMuted,
				notify: relation.following?.notify ?? 'none',
				withReplies: relation.following?.withReplies ?? false,
				followedMessage: relation.isFollowing ? profile!.followedMessage : undefined,
			} : {}),
		} as Promiseable<Packed<S>>;

		return await awaitAll(packed);
	}

	public async packMany<S extends 'MeDetailed' | 'UserDetailedNotMe' | 'UserDetailed' | 'UserLite' = 'UserLite'>(
		users: (MiUser['id'] | MiUser)[],
		me?: { id: MiUser['id'] } | null | undefined,
		options?: {
			schema?: S,
			includeSecrets?: boolean,
		},
	): Promise<Packed<S>[]> {
		// -- IDのみの要素を補完して完全なエンティティ一覧を作る

		// DBからの取得結果は順序が保証されないため、引数で渡された順序に並べ直す
		const idsToFetch = new Set(users.filter((user): user is string => typeof user === 'string'));
		const fetchedUsers = idsToFetch.size > 0
			? new Map((await this.usersRepository.findBy({ id: In([...idsToFetch]) })).map(u => [u.id, u]))
			: new Map<MiUser['id'], MiUser>();

		const _users: MiUser[] = [];
		for (const user of users) {
			if (typeof user !== 'string') {
				_users.push(user);
				continue;
			}

			const fetchedUser = fetchedUsers.get(user);
			if (fetchedUser != null) {
				_users.push(fetchedUser);
				// 同じIDが複数回指定されても結果に含めるのは1回だけ
				fetchedUsers.delete(user);
			}
		}
		if (_users.length === 0) return [];
		const _userIds = _users.map(u => u.id);

		// -- 実行者の有無や指定スキーマの種別によって要否が異なる値群を取得

		const schema = (options?.schema ?? 'UserLite') as S;
		const meId = me ? me.id : null;
		const isDetailed = schema !== 'UserLite';

		const rolePrefetchIds: MiUser['id'][] = [];
		for (const u of _users) {
			if (isDetailed || this.meta.showRoleBadgesOfRemoteUsers || u.host == null) {
				rolePrefetchIds.push(u.id);
			}
		}
		if (meId && rolePrefetchIds.length > 0) rolePrefetchIds.push(meId);

		const [
			profilesMap,
			userMemos,
			userRelations,
			pinNotes,
		] = await Promise.all([
			isDetailed
				? this.userProfilesRepository.findBy({ userId: In(_userIds) })
					.then(profiles => new Map(profiles.map(p => [p.userId, p])))
				: Promise.resolve(new Map<MiUser['id'], MiUserProfile>()),
			isDetailed && meId
				? this.userMemosRepository.findBy({ userId: meId, targetUserId: In(_userIds) })
					.then(memos => new Map(memos.map(memo => [memo.targetUserId, memo.memo])))
				: Promise.resolve(new Map<MiUser['id'], string | null>()),
			isDetailed && meId
				? this.getRelations(meId, _userIds)
				: Promise.resolve(new Map<MiUser['id'], UserRelation>()),
			isDetailed
				? this.userNotePiningsRepository.createQueryBuilder('pin')
					.where('pin.userId IN (:...userIds)', { userIds: _userIds })
					.innerJoinAndSelect('pin.note', 'note')
					.getMany()
					.then(pinsNotes => {
						const map = new Map<MiUser['id'], MiUserNotePining[]>();
						for (const note of pinsNotes) {
							const notes = map.get(note.userId) ?? [];
							notes.push(note);
							map.set(note.userId, notes);
						}
						for (const [, notes] of map.entries()) {
							// pack側ではDESCで取得しているので、それに合わせて降順に並び替えておく
							notes.sort((a, b) => b.id.localeCompare(a.id));
						}
						return map;
					})
				: Promise.resolve(new Map<MiUser['id'], MiUserNotePining[]>()),
			rolePrefetchIds.length > 0 ? this.roleService.prefetchUserAssigns(rolePrefetchIds) : Promise.resolve(),
		]);

		const canSendFollowRequestMap = isDetailed && meId
			? await this.resolveCanSendFollowRequestMap(meId, _users, userRelations)
			: undefined;

		return Promise.all(
			_users.map(u => this.pack(
				u,
				me,
				{
					...options,
					schema,
					userProfile: profilesMap.get(u.id),
					userRelations: userRelations,
					canSendFollowRequestMap: canSendFollowRequestMap,
					userMemos: userMemos,
					pinNotes: pinNotes,
				},
			)),
		);
	}
}
