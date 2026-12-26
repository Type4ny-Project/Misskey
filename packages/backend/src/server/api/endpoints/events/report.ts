/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import type { Config } from '@/config.js';
import type { EventsRepository } from '@/models/_.js';
import { AbuseReportService } from '@/core/AbuseReportService.js';
import { EventService } from '@/core/EventService.js';
import { GetterService } from '@/server/api/GetterService.js';
import { RoleService } from '@/core/RoleService.js';
import { DI } from '@/di-symbols.js';
import { ApiError } from '../../error.js';

export const meta = {
	tags: ['events'],

	requireCredential: true,

	kind: 'write:report-abuse',

	description: 'Report an event to the moderators.',

	errors: {
		noSuchEvent: {
			message: 'No such event.',
			code: 'NO_SUCH_EVENT',
			id: '58460dd4-3089-41f0-8ec6-177803c56e46',
		},
		cannotReportYourself: {
			message: 'Cannot report your own event.',
			code: 'CANNOT_REPORT_YOURSELF',
			id: 'c44bd4ef-370b-4d20-bade-be2ece35d378',
		},
		cannotReportAdmin: {
			message: 'Cannot report the admin.',
			code: 'CANNOT_REPORT_THE_ADMIN',
			id: 'db88ddaa-7a16-4a07-9828-6d9e50fa9624',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		eventId: { type: 'string', format: 'misskey:id' },
		// 題名とURLを付けて保存するため、通報の本文の上限 (2048) より短くする
		comment: { type: 'string', minLength: 1, maxLength: 1536 },
	},
	required: ['eventId', 'comment'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.eventsRepository)
		private eventsRepository: EventsRepository,

		private eventService: EventService,
		private getterService: GetterService,
		private roleService: RoleService,
		private abuseReportService: AbuseReportService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const event = await this.eventsRepository.findOneBy({ id: ps.eventId });
			if (event == null || !(await this.eventService.canViewEvent(event, me))) {
				throw new ApiError(meta.errors.noSuchEvent);
			}

			if (event.createdById === me.id) {
				throw new ApiError(meta.errors.cannotReportYourself);
			}

			const targetUser = await this.getterService.getUser(event.createdById);
			if (await this.roleService.isAdministrator(targetUser)) {
				throw new ApiError(meta.errors.cannotReportAdmin);
			}

			await this.abuseReportService.report([{
				targetUserId: targetUser.id,
				targetUserHost: targetUser.host,
				targetEventId: event.id,
				reporterId: me.id,
				reporterHost: null,
				// メール等の通知やイベントの削除後にも対象が分かるよう、本文にも残す
				comment: `Event: ${event.title}\n${this.config.url}/events/${event.id}\n-----\n${ps.comment}`,
			}]);
		});
	}
}
