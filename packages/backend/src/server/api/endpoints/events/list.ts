/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { Brackets, type SelectQueryBuilder } from 'typeorm';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { QueryService } from '@/core/QueryService.js';
import { MiChannelFollowing, type EventsRepository, type MiEvent } from '@/models/_.js';
import { EventEntityService } from '@/core/entities/EventEntityService.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['events'],

	requireCredential: false,

	kind: 'read:account',

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Event',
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
		offset: { type: 'integer', minimum: 0, default: 0 },
		includeChannelEvents: { type: 'boolean', default: false },
		channelId: { type: 'string', format: 'misskey:id', nullable: true },
		followingChannelsOnly: { type: 'boolean', default: false },
		origin: { type: 'string', enum: ['combined', 'local', 'remote'], default: 'combined' },
	},
	required: [],
} as const;

function followingChannelsQuery(query: SelectQueryBuilder<MiEvent>): string {
	return query.subQuery()
		.select('following.followeeId')
		.from(MiChannelFollowing, 'following')
		.where('following.followerId = :meId')
		.getQuery();
}

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.eventsRepository)
		private eventsRepository: EventsRepository,

		private queryService: QueryService,
		private eventEntityService: EventEntityService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const query = this.queryService.makePaginationQuery(this.eventsRepository.createQueryBuilder('event'), ps.sinceId, ps.untilId)
				.andWhere('event.status = :status', { status: 'approved' });

			if (ps.origin === 'local') {
				query.andWhere('event.uri IS NULL');
			} else if (ps.origin === 'remote') {
				query.andWhere('event.uri IS NOT NULL');
			}

			this.queryService.generateEventFilteringQuery(query, me);

			// Include any event whose time range overlaps the requested window.
			// This keeps long-running or month-spanning events visible in calendar views.
			if (ps.sinceDate != null && ps.untilDate != null) {
				query.andWhere('(event.startAt <= :untilDate AND COALESCE(event.endAt, event.startAt) >= :sinceDate)', {
					sinceDate: new Date(ps.sinceDate),
					untilDate: new Date(ps.untilDate),
				});
			} else if (ps.sinceDate != null) {
				query.andWhere('COALESCE(event.endAt, event.startAt) >= :sinceDate', {
					sinceDate: new Date(ps.sinceDate),
				});
			} else if (ps.untilDate != null) {
				query.andWhere('event.startAt <= :untilDate', {
					untilDate: new Date(ps.untilDate),
				});
			}

			if (ps.channelId != null) {
				query.andWhere('event.channelId = :channelId', { channelId: ps.channelId });
			} else {
				// チャンネルを指定しない一覧には、主催者が一覧に載せると決めたイベントだけを含める
				query.andWhere('event.isListed = TRUE');

				if (ps.followingChannelsOnly) {
					if (me == null) return [];
					query.andWhere(`event.channelId IN (${ followingChannelsQuery(query) })`, { meId: me.id });
				} else if (ps.includeChannelEvents) {
					// 検索に出ないチャンネルの存在を、フォローしていない人に知らせない
					query.leftJoin('event.channel', 'channel');
					query.andWhere(new Brackets(qb => {
						qb.where('event.channelId IS NULL').orWhere('channel.isUnlisted = FALSE');
						if (me != null) qb.orWhere(`event.channelId IN (${ followingChannelsQuery(query) })`, { meId: me.id });
					}));
				} else {
					query.andWhere('event.channelId IS NULL');
				}
			}

			const events = await query
				.orderBy('event.startAt', 'ASC')
				.addOrderBy('event.id', 'ASC')
				.offset(ps.offset)
				.limit(ps.limit)
				.getMany();

			return await this.eventEntityService.packMany(events, me);
		});
	}
}
