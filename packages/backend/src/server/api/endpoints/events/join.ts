/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { EventEntityService } from '@/core/entities/EventEntityService.js';
import { EventParticipationService } from '@/core/EventParticipationService.js';
import { EventService } from '@/core/EventService.js';
import { eventParticipationStatuses } from '@/types.js';
import { ApiError } from '../../error.js';

export const meta = {
	tags: ['events'],

	requireCredential: true,

	prohibitMoved: true,

	kind: 'write:account',

	limit: {
		duration: 1000 * 60 * 60,
		max: 300,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		ref: 'Event',
	},

	errors: {
		noSuchEvent: {
			message: 'No such event.',
			code: 'NO_SUCH_EVENT',
			id: '4e5710e8-eb70-4b62-beb0-96ecee0b5eaa',
		},
		eventClosed: {
			message: 'The event has been cancelled or has already ended.',
			code: 'EVENT_CLOSED',
			id: 'ff92269a-58a6-45e6-a2f5-19566dc32eff',
		},
		eventFull: {
			message: 'The event is full.',
			code: 'EVENT_FULL',
			id: 'd7136b10-068c-4557-90dd-e184b6da28c6',
		},
		blocked: {
			message: 'You cannot join this event because the host blocks you.',
			code: 'YOU_HAVE_BEEN_BLOCKED',
			id: '26d7d860-f4cc-4501-9571-77ae9d27044d',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		eventId: { type: 'string', format: 'misskey:id' },
		status: { type: 'string', enum: eventParticipationStatuses, default: 'going' },
	},
	required: ['eventId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private eventService: EventService,
		private eventParticipationService: EventParticipationService,
		private eventEntityService: EventEntityService,
	) {
		super(meta, paramDef, async (ps, me) => {
			try {
				const event = await this.eventService.getVisibleEvent(ps.eventId, me);
				await this.eventParticipationService.join(event, me, ps.status);
				return await this.eventEntityService.pack(event, me);
			} catch (e) {
				if (e instanceof EventService.NoSuchEventError) throw new ApiError(meta.errors.noSuchEvent);
				if (e instanceof EventParticipationService.EventClosedError) throw new ApiError(meta.errors.eventClosed);
				if (e instanceof EventParticipationService.EventFullError) throw new ApiError(meta.errors.eventFull);
				if (e instanceof EventParticipationService.BlockedError) throw new ApiError(meta.errors.blocked);
				throw e;
			}
		});
	}
}
