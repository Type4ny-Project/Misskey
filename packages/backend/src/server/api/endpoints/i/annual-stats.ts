/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import type { NoteReactionsRepository, NotesRepository } from '@/models/_.js';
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

type NoteAggregation = {
	notesCount: number;
	dayCounts: PostingDayCounts;
	receivedReactionCounts: Map<string, number>;
	receivedReactionsCount: number;
	mostReactedNote: MostReactedNote | null;
};

const NOTE_BATCH_SIZE = 1000;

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

	constructor(
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		@Inject(DI.redis)
		redisClient: Redis.Redis,

		private idService: IdService,
		private reactionService: ReactionService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const currentYear = new Date().getFullYear();
			const year = ps.year ?? currentYear;

			if (year > currentYear) throw new ApiError(meta.errors.futureYear);
			if (year < this.idService.parse(me.id).date.getFullYear()) throw new ApiError(meta.errors.beforeAccountCreation);

			const cache = year === currentYear ? this.currentYearCache : this.pastYearCache;
			return await cache.fetch(`${me.id}:${year}`);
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

		const reactionsCountPromise = this.noteReactionsRepository.createQueryBuilder('reaction')
			.where('reaction.userId = :userId', { userId })
			.andWhere('reaction.id >= :startId', { startId })
			.andWhere('reaction.id < :endId', { endId })
			.getCount();

		const topReactionsPromise = this.noteReactionsRepository.createQueryBuilder('reaction')
			.select('reaction.reaction', 'reaction')
			.addSelect('COUNT(*)', 'count')
			.where('reaction.userId = :userId', { userId })
			.andWhere('reaction.id >= :startId', { startId })
			.andWhere('reaction.id < :endId', { endId })
			.groupBy('reaction.reaction')
			.orderBy('COUNT(*)', 'DESC')
			.addOrderBy('reaction.reaction', 'ASC')
			.limit(5)
			.getRawMany<{ reaction: string; count: string }>();

		const topPostedChannelPromise = this.notesRepository.createQueryBuilder('note')
			.select('note.channelId', 'channelId')
			.addSelect('channel.name', 'channelName')
			.addSelect('COUNT(*)', 'count')
			.innerJoin('note.channel', 'channel')
			.where('note.userId = :userId', { userId })
			.andWhere('note.id >= :startId', { startId })
			.andWhere('note.id < :endId', { endId })
			.andWhere('note.channelId IS NOT NULL')
			.groupBy('note.channelId')
			.addGroupBy('channel.name')
			.orderBy('COUNT(*)', 'DESC')
			.addOrderBy('channel.name', 'ASC')
			.addOrderBy('note.channelId', 'ASC')
			.limit(1)
			.getRawOne<{ channelId: string; channelName: string; count: string }>();

		const [
			notes,
			reactionsCount,
			topReactions,
			topPostedChannel,
		] = await Promise.all([
			notesPromise,
			reactionsCountPromise,
			topReactionsPromise,
			topPostedChannelPromise,
		]);

		const topReceivedReactions = [...notes.receivedReactionCounts.entries()]
			.sort((a, b) => b[1] - a[1] || compareReactionKeys(a[0], b[0]))
			.slice(0, 5)
			.map(([reaction, count]) => ({ reaction, count }));

		return {
			year,
			sinceDate: sinceDate.toISOString(),
			periodEndDate: periodEndDate.toISOString(),
			notesCount: notes.notesCount,
			reactionsCount,
			receivedReactionsCount: notes.receivedReactionsCount,
			postingDaysCount: countPostingDays(notes.dayCounts),
			longestStreakDays: calculateLongestStreak(notes.dayCounts),
			monthlyNotesCounts: calculateMonthlyNotesCounts(year, notes.dayCounts),
			topReactions: toReactionRanking(topReactions),
			topReceivedReactions,
			topPostedChannel: toTopPostedChannel(topPostedChannel),
			mostReactedNote: notes.mostReactedNote,
		};
	}

	private async aggregateNotes(userId: string, startId: string, endId: string): Promise<NoteAggregation> {
		const dayCounts: PostingDayCounts = new Map();
		const receivedReactionCounts = new Map<string, number>();
		let notesCount = 0;
		let receivedReactionsCount = 0;
		let mostReactedNote: MostReactedNote | null = null;
		let lastId: string | null = null;

		while (true) {
			const query = this.notesRepository.createQueryBuilder('note')
				.select('note.id', 'id')
				.addSelect('note.reactions', 'reactions')
				.where('note.userId = :userId', { userId })
				.andWhere('note.id >= :startId', { startId })
				.andWhere('note.id < :endId', { endId });

			if (lastId != null) {
				query.andWhere('note.id > :lastId', { lastId });
			}

			const rows = await query
				.orderBy('note.id', 'ASC')
				.limit(NOTE_BATCH_SIZE)
				.getRawMany<{ id: string; reactions: Record<string, unknown> | string | null }>();

			if (rows.length === 0) break;

			for (const row of rows) {
				notesCount++;
				addPostingDay(dayCounts, this.idService.parse(row.id).date);

				let noteReactionsCount = 0;
				const reactions = parseReactions(row.reactions);
				if (reactions != null) {
					for (const [rawReaction, rawCount] of Object.entries(reactions)) {
						const count = typeof rawCount === 'number' ? rawCount : Number(rawCount);
						if (!Number.isFinite(count) || count <= 0) continue;

						const reaction = this.reactionService.convertLegacyReaction(rawReaction);
						receivedReactionCounts.set(reaction, (receivedReactionCounts.get(reaction) ?? 0) + count);
						noteReactionsCount += count;
					}
				}

				receivedReactionsCount += noteReactionsCount;
				if (noteReactionsCount > 0 && (mostReactedNote == null || noteReactionsCount > mostReactedNote.reactionsCount)) {
					mostReactedNote = { id: row.id, reactionsCount: noteReactionsCount };
				}
			}

			if (rows.length < NOTE_BATCH_SIZE) break;
			lastId = rows[rows.length - 1].id;
		}

		return {
			notesCount,
			dayCounts,
			receivedReactionCounts,
			receivedReactionsCount,
			mostReactedNote,
		};
	}
}

function parseCacheKey(key: string): { userId: string; year: number } {
	const separator = key.lastIndexOf(':');
	return {
		userId: key.slice(0, separator),
		year: Number(key.slice(separator + 1)),
	};
}

function parseReactions(value: Record<string, unknown> | string | null): Record<string, unknown> | null {
	if (value == null) return null;
	if (typeof value === 'string') {
		try {
			const parsed: unknown = JSON.parse(value);
			return parsed != null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
		} catch {
			return null;
		}
	}
	return typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function compareReactionKeys(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function toReactionRanking(items: { reaction: string; count: string }[]): ReactionRanking[] {
	return items.map(item => ({
		reaction: item.reaction,
		count: parseInt(item.count, 10),
	}));
}

function toTopPostedChannel(raw: { channelId: string; channelName: string; count: string } | undefined): TopPostedChannel | null {
	if (raw == null) return null;

	return {
		id: raw.channelId,
		name: raw.channelName,
		notesCount: parseInt(raw.count, 10),
	};
}
