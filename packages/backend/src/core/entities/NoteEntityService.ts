/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { EntityNotFoundError, In } from 'typeorm';
import { ModuleRef } from '@nestjs/core';
import { DI } from '@/di-symbols.js';
import type { Packed } from '@/misc/json-schema.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { MiUser } from '@/models/User.js';
import type { MiNote } from '@/models/Note.js';
import type { MiPoll } from '@/models/Poll.js';
import type { MiPollVote } from '@/models/PollVote.js';
import type { UsersRepository, NotesRepository, FollowingsRepository, PollsRepository, PollVotesRepository, NoteReactionsRepository, ChannelsRepository, MiChannel, MiMeta } from '@/models/_.js';
import { bindThis } from '@/decorators.js';
import { DebounceLoader } from '@/misc/loader.js';
import { IdService } from '@/core/IdService.js';
import { shouldHideNoteByTime } from '@/misc/should-hide-note-by-time.js';
import { isQuotePacked, isRenotePacked } from '@/misc/is-renote.js';
import { ReactionsBufferingService } from '@/core/ReactionsBufferingService.js';
import { CacheService } from '@/core/CacheService.js';
import { hiddenReactionsFromPairs, reactionPairsCoverCounts, subtractUserReactions, type MutedReactionExclusion } from '@/misc/hide-muted-user-reactions.js';
import { getEffectiveReactionLimit, getEmojiReactionCapability, needsInstanceMetadataRefresh } from '@/misc/emoji-reaction-capability.js';
import { trackPromise } from '@/misc/promise-tracker.js';
import type { OnModuleInit } from '@nestjs/common';
import type { CustomEmojiService } from '../CustomEmojiService.js';
import type { ReactionService } from '../ReactionService.js';
import type { UserEntityService } from './UserEntityService.js';
import type { DriveFileEntityService } from './DriveFileEntityService.js';
import type { FederatedInstanceService } from '../FederatedInstanceService.js';
import type { FetchInstanceMetadataService } from '../FetchInstanceMetadataService.js';
import type { RoleService } from '../RoleService.js';

/**
 * renote 先を detail: true で pack する深さの上限
 * (リノート → そのリノート先の引用 → 引用先 までを表示に必要な範囲とする)
 */
const MAX_RENOTE_DETAIL_DEPTH = 2;

function collectLoadedNotes(notes: readonly MiNote[]): MiNote[] {
	const byId = new Map<MiNote['id'], MiNote>();
	const visit = (note: MiNote | null | undefined): void => {
		if (note == null || byId.has(note.id)) return;
		byId.set(note.id, note);
		visit(note.renote);
		visit(note.reply);
	};
	for (const note of notes) visit(note);
	return [...byId.values()];
}

function collectDetailNotes(notes: readonly MiNote[]): MiNote[] {
	const byId = new Map<MiNote['id'], MiNote>();
	const visit = (note: MiNote | null | undefined): void => {
		if (note == null || byId.has(note.id)) return;
		byId.set(note.id, note);
		visit(note.renote);
	};
	for (const note of notes) visit(note);
	return [...byId.values()];
}

function reactionPairsOf(note: MiNote, bufferedPairs: readonly (readonly [string, string])[] | undefined): string[] {
	return (note.reactionAndUserPairCache ?? []).concat((bufferedPairs ?? []).map(pair => pair.join('/')));
}

async function nullIfEntityNotFound<T>(promise: Promise<T>): Promise<T | null> {
	try {
		return await promise;
	} catch (err) {
		if (err instanceof EntityNotFoundError) {
			return null;
		}
		throw err;
	}
}

@Injectable()
export class NoteEntityService implements OnModuleInit {
	private userEntityService: UserEntityService;
	private driveFileEntityService: DriveFileEntityService;
	private customEmojiService: CustomEmojiService;
	private reactionService: ReactionService;
	private reactionsBufferingService: ReactionsBufferingService;
	private idService: IdService;
	private cacheService: CacheService;
	private federatedInstanceService: FederatedInstanceService;
	private fetchInstanceMetadataService: FetchInstanceMetadataService;
	private roleService: RoleService;
	private noteLoader = new DebounceLoader(this.findNoteOrFail);

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.pollsRepository)
		private pollsRepository: PollsRepository,

		@Inject(DI.pollVotesRepository)
		private pollVotesRepository: PollVotesRepository,

		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		//private userEntityService: UserEntityService,
		//private driveFileEntityService: DriveFileEntityService,
		//private customEmojiService: CustomEmojiService,
		//private reactionService: ReactionService,
		//private reactionsBufferingService: ReactionsBufferingService,
		//private idService: IdService,
		//private cacheService: CacheService,
	) {
	}

	onModuleInit() {
		this.userEntityService = this.moduleRef.get('UserEntityService');
		this.driveFileEntityService = this.moduleRef.get('DriveFileEntityService');
		this.customEmojiService = this.moduleRef.get('CustomEmojiService');
		this.reactionService = this.moduleRef.get('ReactionService');
		this.reactionsBufferingService = this.moduleRef.get('ReactionsBufferingService');
		this.idService = this.moduleRef.get('IdService');
		this.cacheService = this.moduleRef.get('CacheService');
		this.federatedInstanceService = this.moduleRef.get('FederatedInstanceService');
		this.fetchInstanceMetadataService = this.moduleRef.get('FetchInstanceMetadataService');
		this.roleService = this.moduleRef.get('RoleService');
	}

	@bindThis
	private treatVisibility(packedNote: Packed<'Note'>): Packed<'Note'>['visibility'] {
		if (packedNote.visibility === 'public' || packedNote.visibility === 'home') {
			// FIXME https://github.com/Type4ny-Project/Misskey/issues/1 完全に消したい
			const followersOnlyBefore = packedNote.user.makeNotesFollowersOnlyBefore;
			if (shouldHideNoteByTime(followersOnlyBefore, packedNote.createdAt)) {
				packedNote.visibility = 'followers';
			}
		}
		return packedNote.visibility;
	}

	@bindThis
	public async shouldHideNote(packedNote: Packed<'Note'>, meId: MiUser['id'] | null): Promise<boolean> {
		if (meId === packedNote.userId) return false;
		// TODO: isVisibleForMe を使うようにしても良さそう(型違うけど)

		// TODO: ugcVisibilityForVisitor が local の場合も、付随するリモートのノートをリンクだけ残して内容を隠せるようにする
		if (meId == null && this.meta.ugcVisibilityForVisitor === 'none') return true;

		if (packedNote.user.requireSigninToViewContents && meId == null) {
			return true;
		}

		const hiddenBefore = packedNote.user.makeNotesHiddenBefore;
		if (shouldHideNoteByTime(hiddenBefore, packedNote.createdAt)) {
			return true;
		}

		// visibility が specified かつ自分が指定されていなかったら非表示
		if (packedNote.visibility === 'specified') {
			if (meId == null) {
				return true;
			} else {
				// 指定されているかどうか
				const specified = packedNote.visibleUserIds!.some(id => meId === id);

				if (!specified) {
					return true;
				}
			}
		}

		// visibility が followers かつ自分が投稿者のフォロワーでなかったら非表示
		if (packedNote.visibility === 'followers') {
			if (meId == null) {
				return true;
			} else if (packedNote.reply && (meId === packedNote.reply.userId)) {
				// 自分の投稿に対するリプライ
				return false;
			} else if (packedNote.mentions && packedNote.mentions.some(id => meId === id)) {
				// 自分へのメンション
				return false;
			} else {
				// フォロワーかどうか
				const followings = await this.cacheService.userFollowingsCache.fetch(meId);
				if (!Object.hasOwn(followings, packedNote.userId)) {
					return true;
				}
			}
		}

		return false;
	}

	@bindThis
	public hideNote(packedNote: Packed<'Note'>): void {
		packedNote.visibleUserIds = undefined;
		packedNote.fileIds = [];
		packedNote.files = [];
		packedNote.text = null;
		packedNote.poll = undefined;
		packedNote.cw = null;
		packedNote.isHidden = true;
		// TODO: hiddenReason みたいなのを提供しても良さそう
	}

	@bindThis
	private async populatePoll(note: Pick<MiNote, 'id'>, meId: MiUser['id'] | null) {
		const [poll, votes] = await Promise.all([
			this.pollsRepository.findOneByOrFail({ noteId: note.id }),
			meId ? this.pollVotesRepository.findBy({
				userId: meId,
				noteId: note.id,
			}) : Promise.resolve([]),
		]);
		return this.packPoll(poll, votes);
	}

	private packPoll(poll: MiPoll, votes: MiPollVote[]) {
		const choices = poll.choices.map((c, index) => ({
			text: c,
			votes: poll.votes[index],
			isVoted: false,
		}));

		if (votes.length > 0) {
			if (poll.multiple) {
				for (const vote of votes) {
					if (choices[vote.choice]) choices[vote.choice].isVoted = true;
				}
			} else {
				if (choices[votes[0].choice]) choices[votes[0].choice].isVoted = true;
			}
		}

		return {
			multiple: poll.multiple,
			expiresAt: poll.expiresAt?.toISOString() ?? null,
			choices,
		};
	}

	private async loadPolls(notes: MiNote[], meId: MiUser['id'] | null) {
		const ids = notes.filter(note => note.hasPoll).map(note => note.id);
		if (ids.length === 0) return;

		const [polls, votes] = await Promise.all([
			this.pollsRepository.findBy({ noteId: In(ids) }),
			meId ? this.pollVotesRepository.findBy({ userId: meId, noteId: In(ids) }) : [],
		]);
		const byNote = Map.groupBy(votes, vote => vote.noteId);
		return new Map(polls.map(poll => [poll.noteId, this.packPoll(poll, byNote.get(poll.noteId) ?? [])]));
	}

	@bindThis
	public async withMyPollVotes(note: Packed<'Note'>, meId: MiUser['id'] | null): Promise<Packed<'Note'>> {
		const [poll, renote, reply] = await Promise.all([
			note.poll ? this.populatePoll(note, meId) : note.poll,
			note.renote ? this.withMyPollVotes(note.renote, meId) : note.renote,
			note.reply ? this.withMyPollVotes(note.reply, meId) : note.reply,
		]);

		if (poll === note.poll && renote === note.renote && reply === note.reply) return note;

		return { ...note, poll, renote, reply };
	}

	@bindThis
	public async populateMyReaction(note: { id: MiNote['id']; reactions: MiNote['reactions']; reactionAndUserPairCache?: MiNote['reactionAndUserPairCache']; }, meId: MiUser['id'], _hint_?: {
		myReactions: Map<MiNote['id'], string | null>;
	}) {
		if (_hint_?.myReactions?.has(note.id)) {
			const reaction = _hint_.myReactions.get(note.id);
			if (reaction) {
				return this.reactionService.convertLegacyReaction(reaction);
			} else {
				return undefined;
			}
		}

		const reactionsCount = Object.values(note.reactions).reduce((a, b) => a + b, 0);
		if (reactionsCount === 0) return undefined;
		if (note.reactionAndUserPairCache && reactionsCount <= note.reactionAndUserPairCache.length) {
			const pair = note.reactionAndUserPairCache.find(p => p.startsWith(`${meId}/`));
			if (pair) {
				return this.reactionService.convertLegacyReaction(pair.split('/')[1]);
			} else {
				return undefined;
			}
		}

		// パフォーマンスのためノートが作成されてから2秒以上経っていない場合はリアクションを取得しない
		if (this.idService.parse(note.id).date.getTime() + 2000 > Date.now()) {
			return undefined;
		}

		const reaction = await this.noteReactionsRepository.findOneBy({
			userId: meId,
			noteId: note.id,
		});

		if (reaction) {
			return this.reactionService.convertLegacyReaction(reaction.reaction);
		}

		return undefined;
	}

	@bindThis
	public async populateMyReactions(
		note: {
			id: MiNote['id'];
			reactionCount?: number;
			reactions?: MiNote['reactions'];
			reactionAndUserPairCache?: MiNote['reactionAndUserPairCache'];
		},
		meId: MiUser['id'],
		_hint_?: {
			myReactionsList?: Map<MiNote['id'], string[]>;
		},
	) {
		if (_hint_?.myReactionsList?.has(note.id)) {
			const list = _hint_.myReactionsList.get(note.id)!;
			return list.length > 0
				? list.map(reaction => this.reactionService.convertLegacyReaction(reaction))
				: undefined;
		}

		const reactionsCount = note.reactionCount ?? (note.reactions ? Object.values(note.reactions).reduce((a, b) => a + b, 0) : undefined);
		if (reactionsCount === 0) return undefined;

		// バッファリング中は、保存済みのペアに削除前のリアクションが残っている場合がある
		if (!this.meta.enableReactionsBuffering && note.reactionAndUserPairCache != null && reactionsCount != null && reactionsCount <= note.reactionAndUserPairCache.length) {
			const pairs = note.reactionAndUserPairCache.filter(pair => pair.startsWith(`${meId}/`));
			return pairs.length > 0 ? pairs.map(pair => this.reactionService.convertLegacyReaction(pair.split('/')[1])) : undefined;
		}

		const reactions = await this.noteReactionsRepository.findBy({
			userId: meId,
			noteId: note.id,
		});

		if (reactions.length > 0) {
			return reactions.map(reaction => this.reactionService.convertLegacyReaction(reaction.reaction));
		}

		return undefined;
	}

	@bindThis
	public async withMyRenoteReaction(note: Packed<'Note'>, meId: MiUser['id'] | null): Promise<Packed<'Note'>> {
		if (meId == null) return note;
		if (!isRenotePacked(note) || isQuotePacked(note)) return note;
		if (note.renote == null || Object.keys(note.renote.reactions).length === 0) return note;

		const myReactions = await this.populateMyReactions(note.renote, meId);
		const renote = { ...note.renote, myReaction: myReactions?.[0], myReactions };
		return { ...note, renote };
	}

	@bindThis
	public async isVisibleForMe(note: MiNote, meId: MiUser['id'] | null): Promise<boolean> {
		// This code must always be synchronized with the checks in QueryService.generateVisibilityQuery.
		// visibility が specified かつ自分が指定されていなかったら非表示
		if (note.visibility === 'specified') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else {
				// 指定されているかどうか
				return note.visibleUserIds.some(id => meId === id);
			}
		}

		// visibility が followers かつ自分が投稿者のフォロワーでなかったら非表示
		if (note.visibility === 'followers') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else if (note.replyUserId && (meId === note.replyUserId)) {
				// 自分の投稿に対するリプライ
				return true;
			} else if (note.mentions && note.mentions.some(id => meId === id)) {
				// 自分へのメンション
				return true;
			} else {
				// フォロワーかどうか
				const [following, user] = await Promise.all([
					this.followingsRepository.count({
						where: {
							followeeId: note.userId,
							followerId: meId,
						},
						take: 1,
					}),
					this.usersRepository.findOneByOrFail({ id: meId }),
				]);

				/* If we know the following, everyhting is fine.

				But if we do not know the following, it might be that both the
				author of the note and the author of the like are remote users,
				in which case we can never know the following. Instead we have
				to assume that the users are following each other.
				*/
				return following > 0 || (note.userHost != null && user.host != null);
			}
		}

		return true;
	}

	@bindThis
	public async packAttachedFiles(fileIds: MiNote['fileIds'], packedFiles: Map<MiNote['fileIds'][number], Packed<'DriveFile'> | null>): Promise<Packed<'DriveFile'>[]> {
		const missingIds = [];
		for (const id of fileIds) {
			if (!packedFiles.has(id)) missingIds.push(id);
		}
		if (missingIds.length) {
			const additionalMap = await this.driveFileEntityService.packManyByIdsMap(missingIds);
			for (const [k, v] of additionalMap) {
				packedFiles.set(k, v);
			}
		}
		return fileIds.map(id => packedFiles.get(id)).filter(x => x != null);
	}

	@bindThis
	private async loadMutedReactionKeys(noteIds: MiNote['id'][], mutedUserIds: ReadonlySet<string>): Promise<Map<MiNote['id'], string[]>> {
		const result = new Map<MiNote['id'], string[]>();
		if (noteIds.length === 0 || mutedUserIds.size === 0) return result;

		const rows = await this.noteReactionsRepository.find({
			where: {
				noteId: In(noteIds),
				userId: In([...mutedUserIds]),
			},
			select: {
				noteId: true,
				reaction: true,
			},
		});

		for (const row of rows) {
			const key = this.reactionService.convertLegacyReaction(row.reaction);
			const list = result.get(row.noteId);
			if (list) {
				list.push(key);
			} else {
				result.set(row.noteId, [key]);
			}
		}

		return result;
	}

	/**
	 * 閲覧者がミュートしているユーザーのリアクションを、その閲覧者向けの件数から除く。
	 * ミュート集合は userMutingsCache を使い、ペアキャッシュが全件数を覆うノートには追加クエリを出さない。
	 */
	@bindThis
	private async prepareMutedReactionExclusion(
		notes: readonly MiNote[],
		meId: MiUser['id'],
		bufferedReactions: Map<MiNote['id'], { deltas: Record<string, number>; pairs: ([MiUser['id'], string])[] }> | null,
	): Promise<MutedReactionExclusion> {
		const cached = await this.cacheService.userMutingsCache.fetch(meId);
		const mutedUserIds = new Set([...cached].filter(id => id !== meId));
		const queried = new Map<string, readonly string[]>();
		if (mutedUserIds.size === 0) return { mutedUserIds, queried };

		const needQuery: MiNote['id'][] = [];
		for (const note of notes) {
			const merged = this.reactionService.convertLegacyReactions(this.reactionsBufferingService.mergeReactions(note.reactions, bufferedReactions?.get(note.id)?.deltas ?? {}));
			const pairs = reactionPairsOf(note, bufferedReactions?.get(note.id)?.pairs);
			if (!reactionPairsCoverCounts(merged, new Set(pairs).size)) {
				needQuery.push(note.id);
			}
		}

		if (needQuery.length > 0) {
			const loaded = await this.loadMutedReactionKeys(needQuery, mutedUserIds);
			for (const id of needQuery) {
				queried.set(id, loaded.get(id) ?? []);
			}
		}

		return { mutedUserIds, queried };
	}

	@bindThis
	private async applyMutedReactionExclusion(
		noteId: MiNote['id'],
		reactions: MiNote['reactions'],
		pairs: readonly string[],
		meId: MiUser['id'] | null,
		exclusion?: MutedReactionExclusion,
	): Promise<MiNote['reactions']> {
		if (meId == null || Object.keys(reactions).length === 0) return reactions;

		const prepared = exclusion ?? await this.prepareMutedReactionExclusion([{
			id: noteId,
			reactions,
			reactionAndUserPairCache: [...pairs],
		} as MiNote], meId, null);
		if (prepared.mutedUserIds.size === 0) return reactions;

		let hidden: readonly string[];
		if (prepared.queried.has(noteId)) {
			hidden = prepared.queried.get(noteId) ?? [];
		} else if (reactionPairsCoverCounts(reactions, new Set(pairs).size)) {
			hidden = hiddenReactionsFromPairs(pairs, prepared.mutedUserIds, meId, reaction => this.reactionService.convertLegacyReaction(reaction));
		} else {
			const loaded = await this.loadMutedReactionKeys([noteId], prepared.mutedUserIds);
			hidden = loaded.get(noteId) ?? [];
		}

		return subtractUserReactions(reactions, hidden);
	}

	@bindThis
	public async pack(
		src: MiNote['id'] | MiNote,
		me?: { id: MiUser['id'] } | null | undefined,
		options?: {
			detail?: boolean;
			skipHide?: boolean;
			withReactionAndUserPairCache?: boolean;
			_depth_?: number;
			_hint_?: {
				bufferedReactions: Map<MiNote['id'], { deltas: Record<string, number>; pairs: ([MiUser['id'], string])[] }> | null;
				myReactions: Map<MiNote['id'], string | null>;
				myReactionsList?: Map<MiNote['id'], string[]>;
				polls?: Map<MiNote['id'], NonNullable<Packed<'Note'>['poll']>>;
				channels?: Map<MiChannel['id'], MiChannel | null>;
				packedFiles: Map<MiNote['fileIds'][number], Packed<'DriveFile'> | null>;
				packedUsers: Map<MiUser['id'], Packed<'UserLite'>>;
				mutedReactionExclusion?: MutedReactionExclusion;
			};
		},
	): Promise<Packed<'Note'>> {
		const opts = Object.assign({
			detail: true,
			skipHide: false,
			withReactionAndUserPairCache: false,
		}, options);

		const meId = me ? me.id : null;
		const depth = opts._depth_ ?? 0;
		const note = typeof src === 'object' ? src : await this.noteLoader.load(src);
		const host = note.userHost;

		const bufferedReactions = opts._hint_?.bufferedReactions != null
			? (opts._hint_.bufferedReactions.get(note.id) ?? { deltas: {}, pairs: [] })
			: this.meta.enableReactionsBuffering
				? await this.reactionsBufferingService.get(note.id)
				: { deltas: {}, pairs: [] };
		const reactions = this.reactionService.convertLegacyReactions(this.reactionsBufferingService.mergeReactions(note.reactions, bufferedReactions.deltas ?? {}));

		const reactionAndUserPairCache = note.reactionAndUserPairCache.concat(bufferedReactions.pairs.map(x => x.join('/')));
		const visibleReactions = await this.applyMutedReactionExclusion(note.id, reactions, reactionAndUserPairCache, meId, opts._hint_?.mutedReactionExclusion);

		let text = note.text;

		if (note.name && (note.url ?? note.uri)) {
			text = `【${note.name}】\n${(note.text ?? '').trim()}\n\n${note.url ?? note.uri}`;
		}

		const channel = note.channelId
			? note.channel
				? note.channel
				: opts._hint_?.channels?.has(note.channelId)
					? (opts._hint_.channels.get(note.channelId) ?? null)
					: await this.channelsRepository.findOneBy({ id: note.channelId })
			: null;

		const myReactionsPromise = opts.detail && meId && Object.keys(reactions).length > 0
			? this.populateMyReactions({
				id: note.id,
				reactions: reactions,
				reactionAndUserPairCache: reactionAndUserPairCache,
			}, meId, options?._hint_)
			: undefined;

		const reactionEmojiNames = Object.keys(visibleReactions)
			.filter(x => x.startsWith(':') && x.includes('@') && !x.includes('@.')) // リモートカスタム絵文字のみ
			.map(x => this.reactionService.decodeReaction(x).reaction.replaceAll(':', ''));
		const packedFiles = options?._hint_?.packedFiles;
		const packedUsers = options?._hint_?.packedUsers;

		// 相手サーバーが絵文字リアクション非対応と分かっている場合は likeOnly 相当として扱う
		let reactionAcceptance = note.reactionAcceptance;
		let targetCapability = getEmojiReactionCapability(null);
		if (note.userHost != null && this.federatedInstanceService != null) {
			const instance = await this.federatedInstanceService.fetch(note.userHost);
			if (instance != null && this.fetchInstanceMetadataService != null && needsInstanceMetadataRefresh(instance)) {
				trackPromise(this.fetchInstanceMetadataService.fetchInstanceMetadata(instance).catch(() => {}));
			}
			targetCapability = getEmojiReactionCapability(instance);
			if (reactionAcceptance !== 'likeOnly' && !targetCapability.supported) {
				reactionAcceptance = 'likeOnly';
			}
		}

		// この閲覧者がこのノートに付けられるリアクションの実効上限 (フロントの + / - ボタン切替用)
		let reactionLimit: number | null = null;
		if (meId != null && this.roleService != null) {
			const policies = await this.roleService.getUserPolicies(meId);
			reactionLimit = getEffectiveReactionLimit(policies.reactionLimit, [
				note.userHost != null ? (targetCapability.maxPerAccount ?? 1) : null,
			]);
		}

		const packed: Packed<'Note'> = await awaitAll({
			id: note.id,
			createdAt: this.idService.parse(note.id).date.toISOString(),
			updatedAt: note.updatedAt ? note.updatedAt.toISOString() : undefined,
			updatedAtHistory: note.updatedAtHistory ? note.updatedAtHistory.map(x => x.toISOString()) : undefined,
			noteEditHistory: note.noteEditHistory.length ? note.noteEditHistory : undefined,
			userId: note.userId,
			user: packedUsers?.get(note.userId) ?? this.userEntityService.pack(note.user ?? note.userId, me),
			text: text,
			cw: note.cw,
			visibility: note.visibility,
			localOnly: note.localOnly,
			reactionAcceptance,
			reactionLimit,
			visibleUserIds: note.visibility === 'specified' ? note.visibleUserIds : undefined,
			renoteCount: note.renoteCount,
			repliesCount: note.repliesCount,
			reactionCount: Object.values(visibleReactions).reduce((a, b) => a + b, 0),
			reactions: visibleReactions,
			reactionEmojis: this.customEmojiService.populateEmojis(reactionEmojiNames, host),
			reactionAndUserPairCache: opts.withReactionAndUserPairCache ? reactionAndUserPairCache : undefined,
			emojis: host != null ? this.customEmojiService.populateEmojis(note.emojis, host) : undefined,
			tags: note.tags.length > 0 ? note.tags : undefined,
			fileIds: note.fileIds,
			files: packedFiles != null ? this.packAttachedFiles(note.fileIds, packedFiles) : this.driveFileEntityService.packManyByIds(note.fileIds),
			replyId: note.replyId,
			renoteId: note.renoteId,
			channelId: note.channelId ?? undefined,
			channel: channel ? {
				id: channel.id,
				name: channel.name,
				color: channel.color,
				isSensitive: channel.isSensitive,
				allowRenoteToExternal: channel.allowRenoteToExternal,
				userId: channel.userId,
			} : undefined,
			mentions: note.mentions.length > 0 ? note.mentions : undefined,
			hasPoll: note.hasPoll || undefined,
			uri: note.uri ?? undefined,
			url: note.url ?? undefined,

			...(opts.detail ? {
				clippedCount: note.clippedCount,

				// そもそもJOINしていない場合はundefined、JOINしたけど存在していなかった場合はnullで区別される
				reply: (note.replyId && note.reply === null) ? null : note.replyId ? nullIfEntityNotFound(this.pack(note.reply ?? note.replyId, me, {
					detail: false,
					skipHide: opts.skipHide,
					withReactionAndUserPairCache: opts.withReactionAndUserPairCache,
					_hint_: options?._hint_,
				})) : undefined,

				// そもそもJOINしていない場合はundefined、JOINしたけど存在していなかった場合はnullで区別される
				renote: (note.renoteId && note.renote === null) ? null : note.renoteId ? nullIfEntityNotFound(this.pack(note.renote ?? note.renoteId, me, {
					// renote 先を詳細に含めるのは一定の深さまでとする
					detail: depth < MAX_RENOTE_DETAIL_DEPTH,
					skipHide: opts.skipHide,
					withReactionAndUserPairCache: opts.withReactionAndUserPairCache,
					_depth_: depth + 1,
					_hint_: options?._hint_,
				})) : undefined,

				poll: note.hasPoll ? opts._hint_?.polls?.get(note.id) ?? this.populatePoll(note, meId) : undefined,

				...(meId && Object.keys(reactions).length > 0 ? {
					myReaction: options?._hint_?.myReactions?.has(note.id)
						? this.populateMyReaction({
							id: note.id,
							reactions: reactions,
							reactionAndUserPairCache: reactionAndUserPairCache,
						}, meId, options?._hint_)
						: myReactionsPromise!.then(rs => rs?.[0]),
					myReactions: myReactionsPromise,
				} : {}),
			} : {}),
		});

		this.treatVisibility(packed);

		if (!opts.skipHide && (await this.shouldHideNote(packed, meId))) {
			this.hideNote(packed);
		}

		return packed;
	}

	@bindThis
	public async packMany(
		notes: MiNote[],
		me?: { id: MiUser['id'] } | null | undefined,
		options?: {
			detail?: boolean;
			skipHide?: boolean;
		},
	) {
		if (notes.length === 0) return [];

		const meId = me ? me.id : null;
		const loadedNotes = collectLoadedNotes(notes);
		const detailNotes = options?.detail === false ? [] : collectDetailNotes(notes);

		const fileIds = [...new Set(loadedNotes.flatMap(n => n.fileIds))];
		const missingChannelIds = [...new Set(loadedNotes.filter(n => n.channelId && !n.channel).map(n => n.channelId!))];

		const userMap = new Map<MiUser['id'], MiUser | MiUser['id']>();
		const addUser = (user: MiUser | null | undefined, userId: MiUser['id'] | null | undefined): void => {
			if (user != null) {
				userMap.set(user.id, user);
			} else if (userId != null && !userMap.has(userId)) {
				userMap.set(userId, userId);
			}
		};
		for (const note of loadedNotes) {
			addUser(note.user, note.userId);
			addUser(note.reply?.user, note.replyUserId);
			addUser(note.renote?.user, note.renoteUserId);
		}
		const users = [...userMap.values()];

		const [
			reactionsPhase,
			packedFiles,
			packedUsers,
			channels,
			polls,
		] = await Promise.all([
			(async () => {
				const bufferedReactions = this.meta.enableReactionsBuffering
					? await this.reactionsBufferingService.getMany(loadedNotes.map(n => n.id))
					: null;

				const myReactionsMap = new Map<MiNote['id'], string | null>();
				const myReactionsListMap = new Map<MiNote['id'], string[]>();

				const fetchMyReactions = async (): Promise<void> => {
					if (!meId || detailNotes.length === 0) return;

					const idsNeedFetchMyReaction = new Set<MiNote['id']>();
					for (const target of detailNotes) {
						const mergedReactions = this.reactionsBufferingService.mergeReactions(
							target.reactions,
							bufferedReactions?.get(target.id)?.deltas ?? {},
						);
						const reactionsCount = Object.values(mergedReactions).reduce((a, b) => a + b, 0);
						if (reactionsCount === 0) {
							myReactionsMap.set(target.id, null);
							myReactionsListMap.set(target.id, []);
						} else if (
							!this.meta.enableReactionsBuffering &&
							reactionsCount <= target.reactionAndUserPairCache.length
						) {
							const pairs = target.reactionAndUserPairCache
								.filter(p => p.startsWith(`${meId}/`))
								.map(p => p.split('/')[1]);
							myReactionsMap.set(target.id, pairs[0] ?? null);
							myReactionsListMap.set(target.id, pairs);
						} else {
							idsNeedFetchMyReaction.add(target.id);
						}
					}

					if (idsNeedFetchMyReaction.size > 0) {
						const rows = await this.noteReactionsRepository.findBy({
							userId: meId,
							noteId: In(Array.from(idsNeedFetchMyReaction)),
						});
						const byNoteId = new Map<MiNote['id'], string[]>();
						for (const row of rows) {
							const list = byNoteId.get(row.noteId);
							if (list) list.push(row.reaction);
							else byNoteId.set(row.noteId, [row.reaction]);
						}
						for (const id of idsNeedFetchMyReaction) {
							const list = byNoteId.get(id) ?? [];
							myReactionsMap.set(id, list[0] ?? null);
							myReactionsListMap.set(id, list);
						}
					}
				};

				const [, mutedReactionExclusion] = await Promise.all([
					fetchMyReactions(),
					meId != null
						? this.prepareMutedReactionExclusion(loadedNotes, meId, bufferedReactions)
						: Promise.resolve(undefined),
				]);

				return {
					bufferedReactions,
					myReactionsMap,
					myReactionsListMap,
					mutedReactionExclusion,
				};
			})(),
			fileIds.length > 0 ? this.driveFileEntityService.packManyByIdsMap(fileIds) : Promise.resolve(new Map<MiNote['fileIds'][number], Packed<'DriveFile'> | null>()),
			this.customEmojiService.prefetchEmojis(this.aggregateNoteEmojis(notes))
				.then(() => this.userEntityService.packMany(users, me))
				.then(packed => new Map(packed.map(u => [u.id, u]))),
			missingChannelIds.length > 0
				? this.channelsRepository.findBy({ id: In(missingChannelIds) }).then(rows => {
					const map = new Map<MiChannel['id'], MiChannel | null>();
					for (const id of missingChannelIds) map.set(id, null);
					for (const row of rows) map.set(row.id, row);
					return map;
				})
				: Promise.resolve(new Map<MiChannel['id'], MiChannel | null>()),
			this.loadPolls(detailNotes, meId),
		]);

		return await Promise.all(notes.map(n => this.pack(n, me, {
			...options,
			_hint_: {
				bufferedReactions: reactionsPhase.bufferedReactions,
				myReactions: reactionsPhase.myReactionsMap,
				myReactionsList: reactionsPhase.myReactionsListMap,
				channels,
				polls,
				packedFiles,
				packedUsers,
				mutedReactionExclusion: reactionsPhase.mutedReactionExclusion,
			},
		})));
	}

	@bindThis
	public aggregateNoteEmojis(notes: MiNote[]) {
		const emojis: { name: string | null; host: string | null; }[] = [];
		const pushEmojis = (names: string[], host: string | null) => {
			for (const name of names) {
				emojis.push(this.customEmojiService.parseEmojiStr(name, host));
			}
		};

		const processedUserIds = new Set<MiUser['id']>();
		const pushUserEmojis = (user: MiUser, host: string | null) => {
			if (processedUserIds.has(user.id)) return;
			processedUserIds.add(user.id);
			pushEmojis(user.emojis, host);
		};

		for (const note of notes) {
			pushEmojis(note.emojis, note.userHost);
			if (note.renote) {
				pushEmojis(note.renote.emojis, note.renote.userHost);
				if (note.renote.user) {
					pushUserEmojis(note.renote.user, note.renote.userHost);
				}
			}
			for (const reaction of Object.keys(note.reactions)) {
				const decoded = this.reactionService.decodeReaction(reaction);
				if (decoded.name != null) emojis.push({ name: decoded.name, host: decoded.host ?? null });
			}
			if (note.user) {
				pushUserEmojis(note.user, note.userHost);
			}
		}
		return emojis.filter(x => x.name != null && x.host != null) as { name: string; host: string; }[];
	}

	@bindThis
	private findNoteOrFail(id: string): Promise<MiNote> {
		return this.notesRepository.findOneOrFail({
			where: { id },
			relations: {
				user: true,
				renote: true,
				reply: true,
			},
		});
	}

	@bindThis
	public async fetchDiffs(noteIds: MiNote['id'][], meId: MiUser['id'] | null = null) {
		if (noteIds.length === 0) return [];
		// TODO: ugcVisibilityForVisitor が local の場合の扱いを shouldHideNote と揃える
		if (meId == null && this.meta.ugcVisibilityForVisitor === 'none') return [];

		const fetched = await this.notesRepository.find({
			where: {
				id: In(noteIds),
			},
			select: {
				id: true,
				userId: true,
				userHost: true,
				visibility: true,
				visibleUserIds: true,
				mentions: true,
				replyUserId: true,
				reactions: true,
				reactionAndUserPairCache: true,
			},
		});

		const notes: MiNote[] = [];
		for (const note of fetched) {
			if (await this.isVisibleForMe(note, meId)) {
				notes.push(note);
			}
		}

		const bufferedReactionsMap = this.meta.enableReactionsBuffering ? await this.reactionsBufferingService.getMany(noteIds) : null;
		const mutedReactionExclusion = meId != null
			? await this.prepareMutedReactionExclusion(notes, meId, bufferedReactionsMap)
			: undefined;

		const packings = notes.map(note => {
			const bufferedReactions = bufferedReactionsMap?.get(note.id);
			const reactions = this.reactionService.convertLegacyReactions(this.reactionsBufferingService.mergeReactions(note.reactions, bufferedReactions?.deltas ?? {}));
			const pairs = reactionPairsOf(note, bufferedReactions?.pairs);

			return this.applyMutedReactionExclusion(note.id, reactions, pairs, meId, mutedReactionExclusion).then(visibleReactions => {
				const reactionEmojiNames = Object.keys(visibleReactions)
					.filter(x => x.startsWith(':') && x.includes('@') && !x.includes('@.')) // リモートカスタム絵文字のみ
					.map(x => this.reactionService.decodeReaction(x).reaction.replaceAll(':', ''));

				return this.customEmojiService.populateEmojis(reactionEmojiNames, note.userHost).then(reactionEmojis => ({
					id: note.id,
					reactions: visibleReactions,
					reactionEmojis,
				}));
			});
		});

		return await Promise.all(packings);
	}
}
