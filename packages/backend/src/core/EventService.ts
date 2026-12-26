/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { IsNull, MoreThanOrEqual } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { EventsRepository, ChannelsRepository, DriveFilesRepository } from '@/models/_.js';
import type { MiEvent } from '@/models/Event.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import { bindThis } from '@/decorators.js';
import { ChannelService } from '@/core/ChannelService.js';
import { EventDeliverService } from '@/core/EventDeliverService.js';
import { EventParticipationService } from '@/core/EventParticipationService.js';
import { IdService } from '@/core/IdService.js';
import { ModerationLogService } from '@/core/ModerationLogService.js';
import { RoleService } from '@/core/RoleService.js';

@Injectable()
export class EventService {
	public static NoSuchEventError = class extends Error {};
	public static NoSuchChannelError = class extends Error {};
	public static NoSuchImageError = class extends Error {};
	public static AccessDeniedError = class extends Error {};
	public static TooManyEventsError = class extends Error {};
	public static InvalidEventTimeRangeError = class extends Error {};

	constructor(
		@Inject(DI.eventsRepository)
		private eventsRepository: EventsRepository,

		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,

		private channelService: ChannelService,
		private eventDeliverService: EventDeliverService,
		private eventParticipationService: EventParticipationService,
		private idService: IdService,
		private roleService: RoleService,
		private moderationLogService: ModerationLogService,
	) {
	}

	@bindThis
	public async canManageEvent(
		event: MiEvent,
		me: Pick<MiUser, 'id'> | null,
	): Promise<boolean> {
		if (me == null) {
			return false;
		}

		const isModerator = await this.roleService.isModerator(me);

		if (event.channelId == null) {
			return isModerator;
		}

		const channel = await this.channelsRepository.findOneBy({ id: event.channelId });
		if (channel == null) {
			return isModerator;
		}

		return await this.channelService.canEditChannel(channel, me, isModerator);
	}

	@bindThis
	public async canViewEvent(
		event: MiEvent,
		me: Pick<MiUser, 'id'> | null,
	): Promise<boolean> {
		if (event.status === 'approved') {
			return true;
		}

		if (me == null) {
			return false;
		}

		if (event.createdById === me.id) {
			return true;
		}

		return await this.canManageEvent(event, me);
	}

	@bindThis
	public async create(params: {
		user: MiLocalUser;
		title: string;
		startAt: Date;
		endAt?: Date | null;
		description?: string | null;
		url?: string | null;
		color?: string | null;
		tags?: string[];
		channelId?: string | null;
		isAllDay?: boolean;
		isOnline?: boolean;
		place?: string | null;
		imageId?: string | null;
		capacity?: number | null;
		isListed?: boolean;
		localOnly?: boolean;
	}): Promise<MiEvent> {
		if (params.endAt != null && params.endAt < params.startAt) {
			throw new EventService.InvalidEventTimeRangeError();
		}

		// Rate limit: count user's events created today
		const now = new Date();
		const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
		const todayCount = await this.eventsRepository.countBy({
			createdById: params.user.id,
			createdAt: MoreThanOrEqual(todayStart),
		});
		const policies = await this.roleService.getUserPolicies(params.user.id);
		if (todayCount >= policies.eventCreationDailyLimit) {
			throw new EventService.TooManyEventsError();
		}

		// Validate channel if provided
		if (params.channelId) {
			const channel = await this.channelsRepository.findOneBy({ id: params.channelId });
			if (!channel) {
				throw new EventService.NoSuchChannelError();
			}
		}

		if (params.imageId != null) {
			await this.assertUsableImage(params.imageId, params.user);
		}

		const event = await this.eventsRepository.insertOne({
			id: this.idService.gen(),
			title: params.title,
			startAt: params.startAt,
			endAt: params.endAt ?? null,
			description: params.description ?? null,
			url: params.url ?? null,
			color: params.color ?? null,
			tags: params.tags ?? [],
			createdById: params.user.id,
			status: 'approved',
			channelId: params.channelId ?? null,
			isAllDay: params.isAllDay ?? false,
			isOnline: params.isOnline ?? false,
			place: params.place ?? null,
			imageId: params.imageId ?? null,
			capacity: params.capacity ?? null,
			isListed: params.isListed ?? true,
			localOnly: params.localOnly ?? false,
			createdAt: now,
			updatedAt: now,
		});

		// 主催者は最初の参加者になる。過去の予定を記録として作ったときは参加者を付けない
		if (!this.eventParticipationService.isEnded(event, now)) {
			await this.eventParticipationService.join(event, params.user, 'going');
		}

		await this.eventDeliverService.deliverChange(null, event);

		return event;
	}

	@bindThis
	public async update(me: MiLocalUser, eventId: MiEvent['id'], params: {
		title?: string;
		startAt?: Date;
		endAt?: Date | null;
		description?: string | null;
		url?: string | null;
		color?: string | null;
		tags?: string[];
		channelId?: string | null;
		isAllDay?: boolean;
		isOnline?: boolean;
		place?: string | null;
		imageId?: string | null;
		capacity?: number | null;
		isListed?: boolean;
		localOnly?: boolean;
	}): Promise<MiEvent> {
		const event = await this.eventsRepository.findOneBy({ id: eventId });
		if (!event) {
			throw new EventService.NoSuchEventError();
		}

		// Only the creator or a moderator can update
		const isModerator = await this.roleService.isModerator(me);
		if (event.createdById !== me.id && !isModerator) {
			throw new EventService.AccessDeniedError();
		}
		// 他のサーバーのイベントの内容は、そのサーバーだけが変えられる
		if (event.uri != null) {
			throw new EventService.AccessDeniedError();
		}

		const startAt = params.startAt ?? event.startAt;
		const endAt = params.endAt !== undefined ? params.endAt : event.endAt;
		if (endAt != null && endAt < startAt) {
			throw new EventService.InvalidEventTimeRangeError();
		}

		// Validate channel if provided
		if (params.channelId !== undefined && params.channelId !== null) {
			const channel = await this.channelsRepository.findOneBy({ id: params.channelId });
			if (!channel) {
				throw new EventService.NoSuchChannelError();
			}
		}

		if (params.imageId != null && params.imageId !== event.imageId) {
			await this.assertUsableImage(params.imageId, me);
		}

		const set: Partial<MiEvent> = {
			updatedAt: new Date(),
		};

		if (params.title !== undefined) set.title = params.title;
		if (params.startAt !== undefined) set.startAt = params.startAt;
		if (params.endAt !== undefined) set.endAt = params.endAt;
		if (params.description !== undefined) set.description = params.description;
		if (params.url !== undefined) set.url = params.url;
		if (params.color !== undefined) set.color = params.color;
		if (params.tags !== undefined) set.tags = params.tags;
		if (params.channelId !== undefined) set.channelId = params.channelId;

		if (params.isAllDay !== undefined) set.isAllDay = params.isAllDay;
		if (params.isOnline !== undefined) set.isOnline = params.isOnline;
		if (params.place !== undefined) set.place = params.place;
		if (params.imageId !== undefined) set.imageId = params.imageId;
		if (params.capacity !== undefined) set.capacity = params.capacity;
		if (params.isListed !== undefined) set.isListed = params.isListed;
		if (params.localOnly !== undefined) set.localOnly = params.localOnly;

		await this.eventsRepository.update(eventId, set);
		const updated = await this.eventsRepository.findOneByOrFail({ id: eventId });

		const isRescheduled = updated.startAt.getTime() !== event.startAt.getTime()
			|| updated.endAt?.getTime() !== event.endAt?.getTime()
			|| updated.isAllDay !== event.isAllDay;
		if (isRescheduled) {
			await this.eventParticipationService.reschedule(updated);
			if (updated.status === 'approved' && !updated.isCancelled && !this.eventParticipationService.isEnded(updated)) {
				await this.eventParticipationService.notifyParticipants(eventId, 'rescheduled', me.id);
			}
		}

		await this.eventDeliverService.deliverChange(event, updated);

		return updated;
	}

	/** イベントを中止する、または中止を取り消す。どちらも主催者だけができる。 */
	@bindThis
	public async setCancelled(me: MiLocalUser, eventId: MiEvent['id'], isCancelled: boolean): Promise<MiEvent> {
		const event = await this.eventsRepository.findOneBy({ id: eventId });
		if (event == null) {
			throw new EventService.NoSuchEventError();
		}
		if (event.createdById !== me.id) {
			throw new EventService.AccessDeniedError();
		}

		const { affected } = await this.eventsRepository.update({ id: eventId, isCancelled: !isCancelled }, {
			isCancelled,
			updatedAt: new Date(),
		});
		if (affected !== 0 && event.status === 'approved' && !this.eventParticipationService.isEnded(event)) {
			await this.eventParticipationService.notifyParticipants(eventId, isCancelled ? 'cancelled' : 'resumed', me.id);
		}

		return await this.deliverUpdated(event);
	}

	@bindThis
	private async deliverUpdated(before: MiEvent): Promise<MiEvent> {
		const after = await this.eventsRepository.findOneByOrFail({ id: before.id });
		await this.eventDeliverService.deliverChange(before, after);
		return after;
	}

	/** 閲覧できるイベントを取得する。閲覧できない場合は、存在しない場合と区別しない。 */
	@bindThis
	public async getVisibleEvent(eventId: MiEvent['id'], me: Pick<MiUser, 'id'> | null): Promise<MiEvent> {
		const event = await this.eventsRepository.findOneBy({ id: eventId });
		if (event == null || !(await this.canViewEvent(event, me))) {
			throw new EventService.NoSuchEventError();
		}
		return event;
	}

	@bindThis
	private async assertUsableImage(fileId: string, user: MiLocalUser): Promise<void> {
		const file = await this.driveFilesRepository.findOneBy({ id: fileId, userId: user.id });
		if (file == null || file.isSensitive || !file.type.startsWith('image/')) {
			throw new EventService.NoSuchImageError();
		}
	}

	@bindThis
	public async delete(me: MiLocalUser, eventId: MiEvent['id']): Promise<void> {
		const event = await this.eventsRepository.findOneBy({ id: eventId });
		if (!event) {
			throw new EventService.NoSuchEventError();
		}

		const isModerator = await this.roleService.isModerator(me);
		if (event.createdById !== me.id && !isModerator) {
			throw new EventService.AccessDeniedError();
		}

		await this.eventDeliverService.deliverChange(event, null);
		await this.eventsRepository.delete(eventId);
		this.logModeration(me, 'deleteEvent', event, isModerator);
	}

	/**
	 * イベントを公開する。
	 * 非公開にされたイベントは、モデレーターか、非公開にした本人だけが公開に戻せる。
	 */
	@bindThis
	public async approve(me: MiLocalUser, eventId: MiEvent['id']): Promise<MiEvent> {
		const event = await this.eventsRepository.findOneBy({ id: eventId });
		if (!event) {
			throw new EventService.NoSuchEventError();
		}

		const isModerator = await this.roleService.isModerator(me);
		if (!isModerator) {
			if (!(await this.canManageEvent(event, me))) {
				throw new EventService.AccessDeniedError();
			}
			if (event.status === 'rejected' && event.approvedById !== me.id) {
				throw new EventService.AccessDeniedError();
			}
		}

		await this.updateStatus(me, event, 'approved', isModerator);
		this.logModeration(me, 'publishEvent', event, isModerator);

		return await this.deliverUpdated(event);
	}

	/** イベントを非公開にする。以後は主催者と管理できる人だけが見られる。 */
	@bindThis
	public async reject(me: MiLocalUser, eventId: MiEvent['id']): Promise<MiEvent> {
		const event = await this.eventsRepository.findOneBy({ id: eventId });
		if (!event) {
			throw new EventService.NoSuchEventError();
		}

		const isModerator = await this.roleService.isModerator(me);
		if (!isModerator) {
			if (!(await this.canManageEvent(event, me))) {
				throw new EventService.AccessDeniedError();
			}
			// 非公開にした人を自分に書き換えて、モデレーターの措置を解除できてしまうのを防ぐ
			if (event.status === 'rejected') {
				return event;
			}
		}

		await this.updateStatus(me, event, 'rejected', isModerator);
		this.logModeration(me, 'hideEvent', event, isModerator);

		return await this.deliverUpdated(event);
	}

	@bindThis
	private async updateStatus(me: MiLocalUser, event: MiEvent, status: 'approved' | 'rejected', isModerator: boolean): Promise<void> {
		// モデレーター以外の操作は、権限を確認した時点から状態が変わっていないときだけ反映する。
		// 確認と更新の間に行われたモデレーターの措置を上書きしないため
		const { affected } = await this.eventsRepository.update(isModerator ? { id: event.id } : {
			id: event.id,
			status: event.status,
			approvedById: event.approvedById ?? IsNull(),
		}, {
			status,
			approvedById: me.id,
			updatedAt: new Date(),
		});
		if (affected === 0) {
			throw new EventService.AccessDeniedError();
		}
	}

	@bindThis
	private logModeration(
		me: MiLocalUser,
		type: 'publishEvent' | 'hideEvent' | 'deleteEvent',
		event: MiEvent,
		isModerator: boolean,
	): void {
		if (!isModerator || event.createdById === me.id) return;

		this.moderationLogService.log(me, type, {
			eventId: event.id,
			eventTitle: event.title,
			eventUserId: event.createdById,
			event,
		});
	}
}
