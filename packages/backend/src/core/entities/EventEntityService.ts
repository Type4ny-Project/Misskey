/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { EventsRepository, ChannelsRepository, DriveFilesRepository, EventParticipationsRepository, MiUser } from '@/models/_.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiEvent } from '@/models/Event.js';
import { bindThis } from '@/decorators.js';
import { DriveFileEntityService } from './DriveFileEntityService.js';
import { UserEntityService } from './UserEntityService.js';

/** 一覧などで顔ぶれを見せるために含める参加者の数 */
const PARTICIPANTS_PREVIEW_LIMIT = 5;

@Injectable()
export class EventEntityService {
	constructor(
		@Inject(DI.eventsRepository)
		private eventsRepository: EventsRepository,

		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,

		@Inject(DI.eventParticipationsRepository)
		private eventParticipationsRepository: EventParticipationsRepository,

		private driveFileEntityService: DriveFileEntityService,
		private userEntityService: UserEntityService,
	) {
	}

	@bindThis
	public async pack(
		src: MiEvent['id'] | MiEvent,
		me?: { id: MiUser['id'] } | null | undefined,
	): Promise<Packed<'Event'>> {
		const event = typeof src === 'object' ? src : await this.eventsRepository.findOneByOrFail({ id: src });
		return (await this.packMany([event], me))[0];
	}

	@bindThis
	public async packMany(
		events: MiEvent[],
		me?: { id: MiUser['id'] } | null | undefined,
	): Promise<Packed<'Event'>[]> {
		if (events.length === 0) return [];

		const eventIds = events.map(event => event.id);
		const channelIds = events.map(event => event.channelId).filter(id => id != null);
		const imageIds = events.map(event => event.imageId).filter(id => id != null);

		const [counts, previews, myParticipations, channels, images] = await Promise.all([
			this.eventParticipationsRepository.createQueryBuilder('participation')
				.select('participation.eventId', 'eventId')
				.addSelect('participation.status', 'status')
				.addSelect('COUNT(*)::int', 'count')
				.where('participation.eventId IN (:...eventIds)', { eventIds })
				.groupBy('participation.eventId')
				.addGroupBy('participation.status')
				.getRawMany<{ eventId: string; status: string; count: number }>(),
			this.getParticipantsPreview(eventIds),
			me != null ? this.eventParticipationsRepository.findBy({ eventId: In(eventIds), userId: me.id }) : [],
			channelIds.length > 0 ? this.channelsRepository.findBy({ id: In(channelIds) }) : [],
			imageIds.length > 0 ? this.driveFilesRepository.findBy({ id: In(imageIds) }) : [],
		]);

		// 非公開にした人が誰かは、本人以外には伝えない
		const getApprovedById = (event: MiEvent) => event.status === 'rejected' && event.approvedById !== me?.id ? null : event.approvedById;

		const userIds = new Set([
			...events.map(event => event.createdById),
			...events.map(getApprovedById).filter(id => id != null),
			...previews.map(preview => preview.userId),
		]);
		const users = new Map((await this.userEntityService.packMany([...userIds], me)).map(user => [user.id, user]));

		const getCount = (eventId: string, status: string) => counts.find(x => x.eventId === eventId && x.status === status)?.count ?? 0;

		return events.map(event => {
			const approvedById = getApprovedById(event);
			const channel = channels.find(x => x.id === event.channelId);
			const image = images.find(x => x.id === event.imageId);
			const myParticipation = myParticipations.find(x => x.eventId === event.id);

			return {
				id: event.id,
				uri: event.uri,
				title: event.title,
				startAt: event.startAt.toISOString(),
				endAt: event.endAt ? event.endAt.toISOString() : null,
				isAllDay: event.isAllDay,
				isOnline: event.isOnline,
				place: event.place,
				description: event.description,
				url: event.url,
				color: event.color,
				tags: event.tags,
				imageId: image?.id ?? null,
				imageUrl: image != null && !image.isSensitive ? this.driveFileEntityService.getPublicUrl(image) : null,
				capacity: event.capacity,
				isCancelled: event.isCancelled,
				isListed: event.isListed,
				localOnly: event.localOnly,
				createdById: event.createdById,
				createdBy: users.get(event.createdById)!,
				status: event.status,
				approvedById,
				approvedBy: approvedById != null ? users.get(approvedById) ?? null : null,
				channelId: event.channelId,
				channel: channel != null ? { id: channel.id, name: channel.name, color: channel.color } : null,
				// 他のサーバーのイベントは、向こうで数えた人数も含める
				goingCount: event.uri != null ? Math.max(getCount(event.id, 'going'), event.remoteGoingCount ?? 0) : getCount(event.id, 'going'),
				interestedCount: getCount(event.id, 'interested'),
				participants: previews.filter(x => x.eventId === event.id).map(x => users.get(x.userId)).filter(x => x != null),
				myParticipation: myParticipation != null ? { status: myParticipation.status, reminder: myParticipation.reminder } : null,
				createdAt: event.createdAt.toISOString(),
				updatedAt: event.updatedAt.toISOString(),
			};
		});
	}

	/** イベントごとに、早く参加した人から数人だけ取得する */
	@bindThis
	private async getParticipantsPreview(eventIds: MiEvent['id'][]): Promise<{ eventId: string; userId: string }[]> {
		return await this.eventParticipationsRepository.query(`
			SELECT "eventId", "userId" FROM (
				SELECT p."id", p."eventId", p."userId", ROW_NUMBER() OVER (PARTITION BY p."eventId" ORDER BY p."id") AS "rank"
				FROM "event_participation" p
				INNER JOIN "user" u ON u."id" = p."userId"
				WHERE p."eventId" = ANY($1) AND p."status" = 'going' AND u."isSuspended" = FALSE
			) ranked
			WHERE "rank" <= $2
			ORDER BY "id"
		`, [eventIds, PARTICIPANTS_PREVIEW_LIMIT]);
	}
}
