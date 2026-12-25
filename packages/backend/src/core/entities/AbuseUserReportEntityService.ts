/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { AbuseUserReportsRepository, EventsRepository } from '@/models/_.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { MiAbuseUserReport } from '@/models/AbuseUserReport.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import type { Packed } from '@/misc/json-schema.js';
import { EventEntityService } from './EventEntityService.js';
import { UserEntityService } from './UserEntityService.js';

@Injectable()
export class AbuseUserReportEntityService {
	constructor(
		@Inject(DI.abuseUserReportsRepository)
		private abuseUserReportsRepository: AbuseUserReportsRepository,

		@Inject(DI.eventsRepository)
		private eventsRepository: EventsRepository,

		private userEntityService: UserEntityService,
		private eventEntityService: EventEntityService,
		private idService: IdService,
	) {
	}

	@bindThis
	public async pack(
		src: MiAbuseUserReport['id'] | MiAbuseUserReport,
		hint?: {
			packedReporter?: Packed<'UserDetailedNotMe'>,
			packedTargetUser?: Packed<'UserDetailedNotMe'>,
			packedAssignee?: Packed<'UserDetailedNotMe'>,
			/** 取得済みで、イベントがもう存在しない場合はnull */
			packedTargetEvent?: Packed<'Event'> | null,
		},
	) {
		const report = typeof src === 'object' ? src : await this.abuseUserReportsRepository.findOneByOrFail({ id: src });

		return await awaitAll({
			id: report.id,
			createdAt: this.idService.parse(report.id).date.toISOString(),
			comment: report.comment,
			resolved: report.resolved,
			reporterId: report.reporterId,
			targetUserId: report.targetUserId,
			targetEventId: report.targetEventId,
			targetEvent: report.targetEventId == null ? null
				: hint?.packedTargetEvent !== undefined ? hint.packedTargetEvent
				: this.eventEntityService.pack(report.targetEvent ?? report.targetEventId),
			assigneeId: report.assigneeId,
			reporter: hint?.packedReporter ?? this.userEntityService.pack(report.reporter ?? report.reporterId, null, {
				schema: 'UserDetailedNotMe',
			}),
			targetUser: hint?.packedTargetUser ?? this.userEntityService.pack(report.targetUser ?? report.targetUserId, null, {
				schema: 'UserDetailedNotMe',
			}),
			assignee: report.assigneeId ? hint?.packedAssignee ?? this.userEntityService.pack(report.assignee ?? report.assigneeId, null, {
				schema: 'UserDetailedNotMe',
			}) : null,
			forwarded: report.forwarded,
			resolvedAs: report.resolvedAs,
			moderationNote: report.moderationNote,
		});
	}

	@bindThis
	public async packMany(
		reports: MiAbuseUserReport[],
	) {
		const _reporters = reports.map(({ reporter, reporterId }) => reporter ?? reporterId);
		const _targetUsers = reports.map(({ targetUser, targetUserId }) => targetUser ?? targetUserId);
		const _assignees = reports.map(({ assignee, assigneeId }) => assignee ?? assigneeId).filter(x => x != null);
		const _userMap = await this.userEntityService.packMany(
			[..._reporters, ..._targetUsers, ..._assignees],
			null,
			{ schema: 'UserDetailedNotMe' },
		).then(users => new Map(users.map(u => [u.id, u])));
		const _targetEventIds = [...new Set(reports.map(({ targetEventId }) => targetEventId).filter(x => x != null))];
		const _eventMap = _targetEventIds.length > 0
			? await this.eventsRepository.findBy({ id: In(_targetEventIds) })
				.then(events => this.eventEntityService.packMany(events))
				.then(events => new Map(events.map(event => [event.id, event])))
			: new Map<string, Packed<'Event'>>();
		return Promise.all(
			reports.map(report => {
				const packedReporter = _userMap.get(report.reporterId);
				const packedTargetUser = _userMap.get(report.targetUserId);
				const packedAssignee = report.assigneeId != null ? _userMap.get(report.assigneeId) : undefined;
				const packedTargetEvent = report.targetEventId != null ? _eventMap.get(report.targetEventId) ?? null : null;
				return this.pack(report, { packedReporter, packedTargetUser, packedAssignee, packedTargetEvent });
			}),
		);
	}
}
