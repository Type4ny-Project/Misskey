/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { Brackets } from 'typeorm';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { MiEventParticipation, type EventsRepository } from '@/models/_.js';
import { EventEntityService } from '@/core/entities/EventEntityService.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['events', 'account'],

	requireCredential: true,

	kind: 'read:account',

	description: 'Upcoming events that you host, are going to, or are interested in.',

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
		offset: { type: 'integer', minimum: 0, default: 0 },
	},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.eventsRepository)
		private eventsRepository: EventsRepository,

		private eventEntityService: EventEntityService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const query = this.eventsRepository.createQueryBuilder('event');
			const participatingQuery = query.subQuery()
				.select('participation.eventId')
				.from(MiEventParticipation, 'participation')
				.where('participation.userId = :meId')
				.getQuery();

			const events = await query
				.where('COALESCE(event.endAt, event.startAt) >= :now', { now: new Date() })
				.andWhere(new Brackets(qb => {
					// 自分が主催するイベントは、非公開にされていても確認できるようにする
					qb.where('event.createdById = :meId')
						.orWhere(`(event.status = 'approved' AND event.id IN (${ participatingQuery }))`);
				}))
				.setParameters({ meId: me.id })
				.orderBy('event.startAt', 'ASC')
				.addOrderBy('event.id', 'ASC')
				.offset(ps.offset)
				.limit(ps.limit)
				.getMany();

			return await this.eventEntityService.packMany(events, me);
		});
	}
}
