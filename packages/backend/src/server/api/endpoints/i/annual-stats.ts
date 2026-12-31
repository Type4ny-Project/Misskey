/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setImmediate } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import type { ChannelsRepository, NoteReactionsRepository, NotesRepository } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '@/server/api/error.js';
import { DI } from '@/di-symbols.js';
import { IdService } from '@/core/IdService.js';
import { ReactionService } from '@/core/ReactionService.js';
import { RedisKVCache } from '@/misc/cache.js';
import {
	addPostingDay,
	calculateLongestStreak,
	calculateMonthlyNotesCounts,
	countPostingDays,
	type PostingDayCounts,
} from '@/misc/annual-stats.js';

type ReactionRanking = {
	reaction: string;
	count: number;
};

type TopPostedChannel = {
	id: string;
	name: string;
	notesCount: number;
};

type MostReactedNote = {
	id: string;
	reactionsCount: number;
};

type AnnualStats = {
	year: number;
	sinceDate: string;
	periodEndDate: string;
	notesCount: number;
	reactionsCount: number;
	receivedReactionsCount: number;
	postingDaysCount: number;
	longestStreakDays: number;
	monthlyNotesCounts: number[];
	topReactions: ReactionRanking[];
	topReceivedReactions: ReactionRanking[];
	topPostedChannel: TopPostedChannel | null;
	mostReactedNote: MostReactedNote | null;
};

const NOTE_BATCH_SIZE = 20000;
const YIELD_INTERVAL = 1000;

function reactionRankingSchema() {
	return {
		type: 'array',
		optional: false,
		nullable: false,
		items: {
			type: 'object',
			optional: false,
			nullable: false,
			properties: {
				reaction: {
					type: 'string',
					optional: false,
					nullable: false,
				},
				count: {
					type: 'number',
					optional: false,
					nullable: false,
				},
			},
		},
	} as const;
}

export const meta = {
	tags: ['account', 'notes', 'reactions'],

	requireCredential: true,

	kind: 'read:account',

	limit: {
		duration: 1000 * 60 * 60,
		max: 60,
	},

	errors: {
		futureYear: {
			message: 'Cannot view stats for a future year.',
			code: 'FUTURE_YEAR',
			id: '481cf32b-e740-4380-a9da-2c8bc53d1006',
		},
		beforeAccountCreation: {
			message: 'Cannot view stats for a year before account creation.',
			code: 'BEFORE_ACCOUNT_CREATION',
			id: 'edd563f2-3bae-4839-b2ac-86c87145c403',
		},
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			currentYear: {
				type: 'integer',
				optional: false, nullable: false,
			},
			minYear: {
				type: 'integer',
				optional: false, nullable: false,
			},
			year: {
				type: 'integer',
				optional: false, nullable: false,
			},
			sinceDate: {
				type: 'string',
				optional: false, nullable: false,
				format: 'date-time',
			},
			periodEndDate: {
				type: 'string',
				optional: false, nullable: false,
				format: 'date-time',
			},
			notesCount: {
				type: 'number',
				optional: false, nullable: false,
			},
			reactionsCount: {
				type: 'number',
				optional: false, nullable: false,
			},
			receivedReactionsCount: {
				type: 'number',
				optional: false, nullable: false,
			},
			postingDaysCount: {
				type: 'number',
				optional: false, nullable: false,
			},
			longestStreakDays: {
				type: 'number',
				optional: false, nullable: false,
			},
			monthlyNotesCounts: {
				type: 'array',
				optional: false, nullable: false,
				items: {
					type: 'number',
					optional: false, nullable: false,
				},
			},
			topReactions: reactionRankingSchema(),
			topReceivedReactions: reactionRankingSchema(),
			topPostedChannel: {
				type: 'object',
				optional: false, nullable: true,
				properties: {
					id: {
						type: 'string',
						optional: false, nullable: false,
					},
					name: {
						type: 'string',
						optional: false, nullable: false,
					},
					notesCount: {
						type: 'number',
						optional: false, nullable: false,
					},
				},
			},
			mostReactedNote: {
				type: 'object',
				optional: false, nullable: true,
				properties: {
					id: {
						type: 'string',
						optional: false, nullable: false,
					},
					reactionsCount: {
						type: 'number',
						optional: false, nullable: false,
					},
				},
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		year: {
			type: 'integer',
			minimum: 2000,
		},
	},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	private readonly currentYearCache: RedisKVCache<AnnualStats>;
	private readonly pastYearCache: RedisKVCache<AnnualStats>;
	private readonly pending = new Map<string, Promise<AnnualStats>>();

	constructor(
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		@Inject(DI.redis)
		redisClient: Redis.Redis,

		private idService: IdService,
		private reactionService: ReactionService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const now = new Date();
			const currentYear = now.getFullYear();
			const minYear = Math.max(2000, this.idService.parse(me.id).date.getFullYear());
			const year = ps.year ?? (now.getMonth() === 0 && minYear < currentYear ? currentYear - 1 : currentYear);

			if (year > currentYear) throw new ApiError(meta.errors.futureYear);
			if (year < minYear) throw new ApiError(meta.errors.beforeAccountCreation);

			const cache = year === currentYear ? this.currentYearCache : this.pastYearCache;
			const key = `${me.id}:${year}`;
			let pending = this.pending.get(key);
			if (pending == null) {
				pending = cache.fetch(key).finally(() => this.pending.delete(key));
				this.pending.set(key, pending);
			}
			return { ...await pending, currentYear, minYear };
		});

		this.currentYearCache = new RedisKVCache<AnnualStats>(redisClient, 'annualStatsCurrentYear', {
			lifetime: 1000 * 60 * 60, // 1h
			memoryCacheLifetime: 1000 * 60 * 5, // 5m
			fetcher: (key) => {
				const { userId, year } = parseCacheKey(key);
				return this.computeStats(userId, year);
			},
			toRedisConverter: (value) => JSON.stringify(value),
			fromRedisConverter: (value) => JSON.parse(value) as AnnualStats,
		});

		this.pastYearCache = new RedisKVCache<AnnualStats>(redisClient, 'annualStatsPastYear', {
			lifetime: 1000 * 60 * 60 * 24, // 1d
			memoryCacheLifetime: 1000 * 60 * 10, // 10m
			fetcher: (key) => {
				const { userId, year } = parseCacheKey(key);
				return this.computeStats(userId, year);
			},
			toRedisConverter: (value) => JSON.stringify(value),
			fromRedisConverter: (value) => JSON.parse(value) as AnnualStats,
		});
	}

	private async computeStats(userId: string, year: number): Promise<AnnualStats> {
		const sinceDate = new Date(year, 0, 1, 0, 0, 0, 0);
		const periodEndDate = new Date(year + 1, 0, 1, 0, 0, 0, 0);
		const startId = this.idService.genMin(sinceDate.getTime());
		const endId = this.idService.genMin(periodEndDate.getTime());

		const notesPromise = this.aggregateNotes(userId, startId, endId);

		const topReactionsPromise = this.noteReactionsRepository.createQueryBuilder('reaction')
			.select('reaction.reaction', 'reaction')
			.addSelect('COUNT(*)', 'count')
			.addSelect('SUM(COUNT(*)) OVER ()', 'total')
			.where('reaction.userId = :userId', { userId })
			.andWhere('reaction.id >= :startId', { startId })
			.andWhere('reaction.id < :endId', { endId })
			.groupBy('reaction.reaction')
			.orderBy('COUNT(*)', 'DESC')
			.addOrderBy('reaction.reaction', 'ASC')
			.limit(5)
			.getRawMany<{ reaction: string; count: string; total: string }>();

		const [notes, topReactions, received] = await Promise.all([
			notesPromise,
			topReactionsPromise,
			this.aggregateReceivedReactions(userId, startId, endId),
		]);

		return {
			year,
			sinceDate: sinceDate.toISOString(),
			periodEndDate: periodEndDate.toISOString(),
			notesCount: notes.notesCount,
			reactionsCount: Number(topReactions[0]?.total ?? 0),
			...received,
			postingDaysCount: countPostingDays(notes.dayCounts),
			longestStreakDays: calculateLongestStreak(notes.dayCounts),
			monthlyNotesCounts: calculateMonthlyNotesCounts(year, notes.dayCounts),
			topReactions: toReactionRanking(topReactions),
			topPostedChannel: notes.topPostedChannel,
		};
	}

	private async aggregateNotes(userId: string, startId: string, endId: string) {
		const dayCounts: PostingDayCounts = new Map();
		const channelCounts = new Map<string, number>();
		let notesCount = 0;
		let lastId: string | null = null;

		while (true) {
			const query = this.notesRepository.createQueryBuilder('note')
				.select('note.id', 'id')
				.addSelect('note.channelId', 'channelId')
				.where('note.userId = :userId', { userId })
				.andWhere('note.id >= :startId', { startId })
				.andWhere('note.id < :endId', { endId });

			if (lastId != null) {
				query.andWhere('note.id > :lastId', { lastId });
			}

			const rows = await query
				.orderBy('note.id', 'ASC')
				.limit(NOTE_BATCH_SIZE)
				.getRawMany<{ id: string; channelId: string | null }>();

			if (rows.length === 0) break;

			for (const row of rows) {
				notesCount++;
				addPostingDay(dayCounts, this.idService.parse(row.id).date);

				if (row.channelId != null) {
					channelCounts.set(row.channelId, (channelCounts.get(row.channelId) ?? 0) + 1);
				}
				if (notesCount % YIELD_INTERVAL === 0) await setImmediate();
			}

			if (rows.length < NOTE_BATCH_SIZE) break;
			lastId = rows[rows.length - 1].id;
		}

		return { notesCount, dayCounts, topPostedChannel: await this.findTopChannel(channelCounts) };
	}

	private async findTopChannel(counts: Map<string, number>): Promise<TopPostedChannel | null> {
		// 同数時の照合順は従来どおりDBに任せる。集計中に候補が全て削除されたら次点へ。
		const groups = new Map<number, string[]>();
		for (const [id, count] of counts) {
			const ids = groups.get(count) ?? [];
			ids.push(id);
			groups.set(count, ids);
		}
		for (const notesCount of [...groups.keys()].sort((a, b) => b - a)) {
			const channel = await this.channelsRepository.createQueryBuilder('channel')
				.select(['channel.id', 'channel.name'])
				.where('channel.id = ANY(:ids)', { ids: groups.get(notesCount) })
				.orderBy('channel.name', 'ASC')
				.addOrderBy('channel.id', 'ASC')
				.limit(1)
				.getOne();
			if (channel != null) return { id: channel.id, name: channel.name, notesCount };
		}
		return null;
	}

	private async aggregateReceivedReactions(userId: string, startId: string, endId: string) {
		// JSONの展開を1回にまとめ、絵文字別の合計と最多のノート1件だけを返す。
		const rows = await this.notesRepository.query<{ id: string | null; reaction: string | null; count: string }[]>(`
			WITH totals AS (
				SELECT n.id, r.key AS reaction, SUM(r.value::bigint) AS count
				FROM note n
				CROSS JOIN LATERAL jsonb_each_text(
					CASE WHEN jsonb_typeof(n.reactions) = 'object' THEN n.reactions ELSE '{}' END
				) r
				WHERE n."userId" = $1 AND n.id >= $2 AND n.id < $3
					AND n.reactions <> '{}'
					AND CASE WHEN r.value ~ '^[0-9]{1,18}$' THEN r.value::bigint > 0 ELSE false END
				GROUP BY GROUPING SETS ((n.id), (r.key))
			)
			SELECT * FROM totals WHERE reaction IS NOT NULL
			UNION ALL
			(SELECT * FROM totals WHERE id IS NOT NULL ORDER BY count DESC, id ASC LIMIT 1)
		`, [userId, startId, endId]);

		let mostReactedNote: MostReactedNote | null = null;
		let receivedReactionsCount = 0;
		const counts = new Map<string, number>();
		for (const [index, row] of rows.entries()) {
			if (index > 0 && index % YIELD_INTERVAL === 0) await setImmediate();
			const count = Number(row.count);
			if (row.id != null) {
				mostReactedNote = { id: row.id, reactionsCount: count };
			} else if (row.reaction != null) {
				const reaction = this.reactionService.convertLegacyReaction(row.reaction);
				counts.set(reaction, (counts.get(reaction) ?? 0) + count);
				receivedReactionsCount += count;
			}
		}
		// 正規化後の全種類を一度にソートせず、上位5件だけを保持する。
		const topReceivedReactions: ReactionRanking[] = [];
		let processed = 0;
		for (const [reaction, count] of counts) {
			if (++processed % YIELD_INTERVAL === 0) await setImmediate();
			const item = { reaction, count };
			const last = topReceivedReactions[4];
			if (last != null && compareReactions(item, last) >= 0) continue;
			topReceivedReactions.push(item);
			topReceivedReactions.sort(compareReactions);
			if (topReceivedReactions.length > 5) topReceivedReactions.pop();
		}
		return { mostReactedNote, receivedReactionsCount, topReceivedReactions };
	}
}

function parseCacheKey(key: string): { userId: string; year: number } {
	const separator = key.lastIndexOf(':');
	return {
		userId: key.slice(0, separator),
		year: Number(key.slice(separator + 1)),
	};
}

function compareReactions(a: ReactionRanking, b: ReactionRanking): number {
	return b.count - a.count || (a.reaction < b.reaction ? -1 : a.reaction > b.reaction ? 1 : 0);
}

function toReactionRanking(items: { reaction: string; count: string }[]): ReactionRanking[] {
	return items.map(item => ({
		reaction: item.reaction,
		count: parseInt(item.count, 10),
	}));
}
