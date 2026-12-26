/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Brackets } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import type { NotesRepository, MiMeta } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { QueryService } from '@/core/QueryService.js';
import ActiveUsersChart from '@/core/chart/charts/active-users.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { DI } from '@/di-symbols.js';
import { IdService } from '@/core/IdService.js';
import { CacheService } from '@/core/CacheService.js';
import { UserFollowingService } from '@/core/UserFollowingService.js';
import { MiLocalUser } from '@/models/User.js';
import { FanoutTimelineEndpointService } from '@/core/FanoutTimelineEndpointService.js';
import { ChannelMutingService } from '@/core/ChannelMutingService.js';
import { ChannelFollowingService } from '@/core/ChannelFollowingService.js';

export const meta = {
	tags: ['notes'],

	requireCredential: true,
	kind: 'read:account',

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Note',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		sinceId: { type: 'string', format: 'misskey:id' },
		untilId: { type: 'string', format: 'misskey:id' },
		sinceDate: { type: 'integer' },
		untilDate: { type: 'integer' },
		allowPartial: { type: 'boolean', default: false }, // true is recommended but for compatibility false by default
		includeMyRenotes: { type: 'boolean', default: true },
		includeRenotedMyNotes: { type: 'boolean', default: true },
		includeLocalRenotes: { type: 'boolean', default: true },
		withFiles: { type: 'boolean', default: false },
		withRenotes: { type: 'boolean', default: true },
	},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.meta)
		private serverSettings: MiMeta,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		private noteEntityService: NoteEntityService,
		private activeUsersChart: ActiveUsersChart,
		private idService: IdService,
		private cacheService: CacheService,
		private fanoutTimelineEndpointService: FanoutTimelineEndpointService,
		private userFollowingService: UserFollowingService,
		private channelMutingService: ChannelMutingService,
		private channelFollowingService: ChannelFollowingService,
		private queryService: QueryService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const untilId = ps.untilId ?? (ps.untilDate ? this.idService.gen(ps.untilDate!) : null);
			const sinceId = ps.sinceId ?? (ps.sinceDate ? this.idService.gen(ps.sinceDate!) : null);

			if (!this.serverSettings.enableFanoutTimeline) {
				const timeline = await this.getFromDb({
					untilId,
					sinceId,
					limit: ps.limit,
					includeMyRenotes: ps.includeMyRenotes,
					includeRenotedMyNotes: ps.includeRenotedMyNotes,
					includeLocalRenotes: ps.includeLocalRenotes,
					withFiles: ps.withFiles,
					withRenotes: ps.withRenotes,
				}, me);

				process.nextTick(() => {
					this.activeUsersChart.read(me);
				});

				return await this.noteEntityService.packMany(timeline, me);
			}

			const [
				followings,
			] = await Promise.all([
				this.cacheService.userFollowingsCache.fetch(me.id),
			]);

			const timeline = this.fanoutTimelineEndpointService.timeline({
				untilId,
				sinceId,
				limit: ps.limit,
				allowPartial: ps.allowPartial,
				me,
				useDbFallback: this.serverSettings.enableFanoutTimelineDbFallback,
				redisTimelines: ps.withFiles ? [`homeTimelineWithFiles:${me.id}`] : [`homeTimeline:${me.id}`],
				alwaysIncludeMyNotes: true,
				excludePureRenotes: !ps.withRenotes,
				noteFilter: note => {
					if (note.reply && note.reply.visibility === 'followers') {
						if (!Object.hasOwn(followings, note.reply.userId) && note.reply.userId !== me.id) return false;
					}

					return true;
				},
				dbFallback: async (untilId, sinceId, limit) => await this.getFromDb({
					untilId,
					sinceId,
					limit,
					includeMyRenotes: ps.includeMyRenotes,
					includeRenotedMyNotes: ps.includeRenotedMyNotes,
					includeLocalRenotes: ps.includeLocalRenotes,
					withFiles: ps.withFiles,
					withRenotes: ps.withRenotes,
				}, me),
			});

			process.nextTick(() => {
				this.activeUsersChart.read(me);
			});

			return timeline;
		});
	}

	private async getFromDb(ps: { untilId: string | null; sinceId: string | null; limit: number; includeMyRenotes: boolean; includeRenotedMyNotes: boolean; includeLocalRenotes: boolean; withFiles: boolean; withRenotes: boolean; }, me: MiLocalUser) {
		const [followees, mutingChannelSet, followingChannelSet] = await Promise.all([
			this.userFollowingService.getFollowees(me.id),
			this.channelMutingService.mutingChannelsCache.fetch(me.id),
			this.channelFollowingService.userFollowingChannelsCache.fetch(me.id),
		]);
		const mutingChannelIds = Array.from(mutingChannelSet);
		const followingChannelIds = Array.from(followingChannelSet).filter(x => !mutingChannelSet.has(x));

		//#region Construct query
		// 過去の小さなページだけ、投稿者ごとの索引を使う。分岐数は自分を含め最大 32。
		const byAuthor = ps.untilId != null && ps.sinceId == null && ps.limit <= 30
			&& followees.length > 0 && followees.length < 32 && followingChannelIds.length === 0
			&& !ps.withFiles && ps.withRenotes && ps.includeMyRenotes && ps.includeRenotedMyNotes && ps.includeLocalRenotes;
		const meOrFolloweeIds = [me.id, ...followees.map(f => f.followeeId)];
		const details = this.notesRepository.createQueryBuilder('note')
			.innerJoinAndSelect('note.user', 'user')
			.leftJoinAndSelect('note.reply', 'reply')
			.leftJoinAndSelect('note.renote', 'renote')
			.leftJoinAndSelect('reply.user', 'replyUser')
			.leftJoinAndSelect('renote.user', 'renoteUser');
		const query = this.queryService.makePaginationQuery(byAuthor ? details.clone() : details, ps.sinceId, ps.untilId);

		if (followees.length > 0 && followingChannelIds.length > 0) {
			// ユーザー・チャンネルともにフォローあり
			query.andWhere(new Brackets(qb => {
				qb
					.where(new Brackets(qb2 => {
						qb2
						.andWhere('note.userId IN (:...meOrFolloweeIds)', { meOrFolloweeIds })
							.andWhere('note.channelId IS NULL');
					}))
					.orWhere('note.channelId IN (:...followingChannelIds)', { followingChannelIds });
			}));
		} else if (followees.length > 0) {
			// ユーザーフォローのみ（チャンネルフォローなし）
			query.andWhere(new Brackets(qb => {
				qb
					.andWhere('note.channelId IS NULL')
					.andWhere('note.userId IN (:...meOrFolloweeIds)', { meOrFolloweeIds });
				if (mutingChannelIds.length > 0) {
					qb.andWhere(new Brackets(qb2 => {
						qb2.orWhere('note.renoteChannelId IS NULL');
						qb2.orWhere('note.renoteChannelId NOT IN (:...mutingChannelIds)', { mutingChannelIds });
					}));
				}
			}));
		} else if (followingChannelIds.length > 0) {
			// チャンネルフォローのみ（ユーザーフォローなし）
			query.andWhere(new Brackets(qb => {
				qb
					// renoteChannelIdは見る必要が無い
					// ・HTLに流れてくるチャンネル＝フォローしているチャンネル
					// ・HTLにフォロー外のチャンネルが流れるのは、フォローしているユーザがそのチャンネル投稿をリノートした場合のみ
					// つまり、ユーザフォローしてない前提のこのブロックでは見る必要が無い
					.where('note.channelId IN (:...followingChannelIds)', { followingChannelIds })
					.orWhere('note.userId = :meId', { meId: me.id });
			}));
		} else {
			// フォローなし
			query.andWhere(new Brackets(qb => {
				qb
					.andWhere('note.channelId IS NULL')
					.andWhere('note.userId = :meId', { meId: me.id });
			}));
		}

		query.andWhere(new Brackets(qb => {
			qb
				.where('note.replyId IS NULL') // 返信ではない
				.orWhere(new Brackets(qb => {
					qb // 返信だけど投稿者自身への返信
						.where('note.replyId IS NOT NULL')
						.andWhere('note.replyUserId = note.userId');
				}));
		}));

		this.queryService.generateVisibilityQuery(query, me);
		this.queryService.generateBaseNoteFilteringQuery(query, me);
		this.queryService.generateMutedUserRenotesQueryForNotes(query, me);

		if (ps.includeMyRenotes === false) {
			query.andWhere(new Brackets(qb => {
				qb.orWhere('note.userId != :meId', { meId: me.id });
				qb.orWhere('note.renoteId IS NULL');
				qb.orWhere('note.text IS NOT NULL');
				qb.orWhere('note.fileIds != \'{}\'');
				qb.orWhere('0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id)');
			}));
		}

		if (ps.includeRenotedMyNotes === false) {
			query.andWhere(new Brackets(qb => {
				qb.orWhere('note.renoteUserId != :meId', { meId: me.id });
				qb.orWhere('note.renoteId IS NULL');
				qb.orWhere('note.text IS NOT NULL');
				qb.orWhere('note.fileIds != \'{}\'');
				qb.orWhere('0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id)');
			}));
		}

		if (ps.includeLocalRenotes === false) {
			query.andWhere(new Brackets(qb => {
				qb.orWhere('note.renoteUserHost IS NOT NULL');
				qb.orWhere('note.renoteId IS NULL');
				qb.orWhere('note.text IS NOT NULL');
				qb.orWhere('note.fileIds != \'{}\'');
				qb.orWhere('0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id)');
			}));
		}

		if (ps.withFiles) {
			query.andWhere('note.fileIds != \'{}\'');
		}

		if (ps.withRenotes === false) {
			query.andWhere(new Brackets(qb => {
				qb.orWhere('note.renoteId IS NULL');
				qb.orWhere(new Brackets(qb => {
					qb.orWhere('note.text IS NOT NULL');
					qb.orWhere('note.fileIds != \'{}\'');
					qb.orWhere('0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id)');
				}));
			}));
		}
		//#endregion

		if (byAuthor) {
			// (userId, id) 索引の降順を UNION ALL でマージする。投稿者ごとに件数を
			// 打ち切ると、返信や公開範囲で除外された分を補えないため LIMIT は判定後だけに置く。
			// SQL に埋め込むのは配列の添字だけ。投稿者 ID と境界値はパラメーターで渡す。
			const authors = [...new Set(meOrFolloweeIds)];
			const candidates = authors.map((_, i) => `(
				SELECT n.id, n."renoteUserId" FROM note n
				WHERE n."userId" = (SELECT ids[${i + 1}] FROM eligible)
					AND n.id < :untilId
					AND n."channelId" IS NULL
					AND (n."replyId" IS NULL OR n."replyUserId" = n."userId")
					AND (n.visibility <> 'specified' OR n."userId" = :viewerId OR n."visibleUserIds" @> ARRAY[:viewerId]::varchar[])
				ORDER BY n.id DESC
			)`).join(' UNION ALL ');
			const visible = query.select('1').orderBy().andWhere('note.id = head.id');

			// 除外する投稿者やチャンネル投稿に新着が集中しても、投稿ごとの結合を繰り返さない。
			// 候補には従来の表示条件をすべて適用し、同じ SQL で詳細まで取得する。
			// OFFSET 0 は候補の並べ替えと可視性判定の結合が一体化するのを防ぐ。
			return details
				.where(`note.id = ANY(ARRAY(
					WITH excluded AS MATERIALIZED (
						SELECT "muteeId" AS id FROM muting WHERE "muterId" = :viewerId
						UNION ALL
						SELECT "blockerId" FROM blocking WHERE "blockeeId" = :viewerId
					), eligible AS MATERIALIZED (
						SELECT ARRAY(
							SELECT a.id FROM unnest(CAST(:timelineAuthors AS varchar[])) AS a(id)
							WHERE a.id NOT IN (SELECT id FROM excluded)
								AND EXISTS (SELECT 1 FROM "user" u WHERE u.id = a.id AND NOT u."isSuspended")
						) AS ids
					)
					SELECT head.id FROM (${candidates} ORDER BY id DESC OFFSET 0) AS head
					WHERE (head."renoteUserId" IS NULL OR head."renoteUserId" NOT IN (SELECT id FROM excluded))
						AND EXISTS (${visible.getQuery()} OFFSET 0)
					ORDER BY head.id DESC LIMIT :pageSize
				))`, { ...visible.getParameters(), timelineAuthors: authors, viewerId: me.id, pageSize: ps.limit })
				.orderBy('note.id', 'DESC')
				.getMany();
		}
		return await query.limit(ps.limit).getMany();
	}
}
