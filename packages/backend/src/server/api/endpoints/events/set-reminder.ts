/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { EventEntityService } from '@/core/entities/EventEntityService.js';
import { EventParticipationService } from '@/core/EventParticipationService.js';
import { EventService } from '@/core/EventService.js';
import { eventReminders } from '@/types.js';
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
			id: '2cb23516-a29d-45a0-85e8-39c6e2104081',
		},
		notParticipating: {
			message: 'You are not participating in this event.',
			code: 'NOT_PARTICIPATING',
			id: 'cc872276-e8cc-4db3-a066-31fec94f7877',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		eventId: { type: 'string', format: 'misskey:id' },
		reminder: { type: 'string', enum: eventReminders },
	},
	required: ['eventId', 'reminder'],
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
				await this.eventParticipationService.setReminder(event, me, ps.reminder);
				return await this.eventEntityService.pack(event, me);
			} catch (e) {
				if (e instanceof EventService.NoSuchEventError) throw new ApiError(meta.errors.noSuchEvent);
				if (e instanceof EventParticipationService.NotParticipatingError) throw new ApiError(meta.errors.notParticipating);
				throw e;
			}
		});
	}
}
