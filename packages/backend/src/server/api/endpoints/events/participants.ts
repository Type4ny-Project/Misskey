/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { EventService } from '@/core/EventService.js';
import { QueryService } from '@/core/QueryService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { IdService } from '@/core/IdService.js';
import type { EventParticipationsRepository } from '@/models/_.js';
import { eventParticipationStatuses } from '@/types.js';
import { DI } from '@/di-symbols.js';
import { ApiError } from '../../error.js';

export const meta = {
	tags: ['events', 'users'],

	requireCredential: false,

	kind: 'read:account',

	errors: {
		noSuchEvent: {
			message: 'No such event.',
			code: 'NO_SUCH_EVENT',
			id: '3b62613d-fc6d-4f96-a8e2-b7dc12d1ec7a',
		},
	},

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			properties: {
				id: {
					type: 'string',
					optional: false, nullable: false,
					format: 'id',
				},
				createdAt: {
					type: 'string',
					optional: false, nullable: false,
					format: 'date-time',
				},
				user: {
					type: 'object',
					optional: false, nullable: false,
					ref: 'UserLite',
				},
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		eventId: { type: 'string', format: 'misskey:id' },
		status: { type: 'string', enum: eventParticipationStatuses, default: 'going' },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
		sinceId: { type: 'string', format: 'misskey:id' },
		untilId: { type: 'string', format: 'misskey:id' },
	},
	required: ['eventId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.eventParticipationsRepository)
		private eventParticipationsRepository: EventParticipationsRepository,

		private eventService: EventService,
		private idService: IdService,
		private queryService: QueryService,
		private userEntityService: UserEntityService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const event = await this.eventService.getVisibleEvent(ps.eventId, me).catch(e => {
				if (e instanceof EventService.NoSuchEventError) throw new ApiError(meta.errors.noSuchEvent);
				throw e;
			});

			const participations = await this.queryService.makePaginationQuery(this.eventParticipationsRepository.createQueryBuilder('participation'), ps.sinceId, ps.untilId)
				.andWhere('participation.eventId = :eventId', { eventId: event.id })
				.andWhere('participation.status = :status', { status: ps.status })
				.innerJoinAndSelect('participation.user', 'user')
				.andWhere('user.isSuspended = FALSE')
				.limit(ps.limit)
				.getMany();

			const users = new Map((await this.userEntityService.packMany(participations.map(x => x.user!), me)).map(user => [user.id, user]));

			return participations.map(x => ({
				id: x.id,
				createdAt: this.idService.parse(x.id).date.toISOString(),
				user: users.get(x.userId)!,
			}));
		});
	}
}
