/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource, IsNull, LessThanOrEqual, Not } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { EventParticipationsRepository } from '@/models/_.js';
import { MiEvent } from '@/models/Event.js';
import { MiEventParticipation } from '@/models/EventParticipation.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { eventNotificationReasons } from '@/types.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { NotificationService } from '@/core/NotificationService.js';
import { UserBlockingService } from '@/core/UserBlockingService.js';

const HOUR = 1000 * 60 * 60;

/** 開始の何ミリ秒前に知らせるか。早い順に並べる */
const REMINDER_OFFSETS: Record<MiEventParticipation['reminder'], number[]> = {
	none: [],
	start: [0],
	hour: [HOUR],
	both: [HOUR * 24, HOUR],
};

/** サーバーの停止などで通知が遅れたとき、開始からこの時間を過ぎていたら知らせない */
const REMINDER_GRACE_PERIOD = HOUR;

const REMINDER_BATCH_SIZE = 100;

@Injectable()
export class EventParticipationService {
	public static EventClosedError = class extends Error {};
	public static EventFullError = class extends Error {};
	public static BlockedError = class extends Error {};
	public static NotParticipatingError = class extends Error {};

	constructor(
		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.eventParticipationsRepository)
		private eventParticipationsRepository: EventParticipationsRepository,

		private idService: IdService,
		private notificationService: NotificationService,
		private userBlockingService: UserBlockingService,
	) {
	}

	@bindThis
	public isEnded(event: MiEvent, now = new Date()): boolean {
		return (event.endAt ?? event.startAt) < now;
	}

	@bindThis
	public async join(event: MiEvent, me: MiLocalUser, status: MiEventParticipation['status']): Promise<void> {
		if (await this.userBlockingService.checkBlocked(event.createdById, me.id)) {
			throw new EventParticipationService.BlockedError();
		}

		await this.db.transaction(async manager => {
			// 同時に参加しても定員を超えないよう、イベントごとに順番に処理する
			const current = await manager.findOne(MiEvent, { where: { id: event.id }, lock: { mode: 'pessimistic_write' } });
			if (current == null || current.isCancelled || this.isEnded(current)) {
				throw new EventParticipationService.EventClosedError();
			}

			const existing = await manager.findOneBy(MiEventParticipation, { eventId: event.id, userId: me.id });
			if (existing?.status === status) return;

			if (status === 'going' && current.capacity != null) {
				const count = await manager.countBy(MiEventParticipation, { eventId: event.id, status: 'going' });
				if (count >= current.capacity) {
					throw new EventParticipationService.EventFullError();
				}
			}

			if (existing != null) {
				await manager.update(MiEventParticipation, existing.id, { status });
			} else {
				await manager.insert(MiEventParticipation, {
					id: this.idService.gen(),
					eventId: event.id,
					userId: me.id,
					status,
					reminder: 'hour',
					nextReminderAt: this.getNextReminderAt(current.startAt, 'hour', new Date()),
				});
			}
		});
	}

	@bindThis
	public async leave(eventId: MiEvent['id'], me: MiLocalUser): Promise<void> {
		await this.eventParticipationsRepository.delete({ eventId, userId: me.id });
	}

	@bindThis
	public async setReminder(event: MiEvent, me: MiLocalUser, reminder: MiEventParticipation['reminder']): Promise<void> {
		const { affected } = await this.eventParticipationsRepository.update({ eventId: event.id, userId: me.id }, {
			reminder,
			nextReminderAt: this.getNextReminderAt(event.startAt, reminder, new Date()),
		});
		if (affected === 0) {
			throw new EventParticipationService.NotParticipatingError();
		}
	}

	/** 開催日時が変わったとき、変更後の日時に合わせて知らせる日時を決め直す */
	@bindThis
	public async reschedule(event: MiEvent): Promise<void> {
		const now = new Date();
		for (const reminder of Object.keys(REMINDER_OFFSETS) as MiEventParticipation['reminder'][]) {
			await this.eventParticipationsRepository.update({ eventId: event.id, reminder }, {
				nextReminderAt: this.getNextReminderAt(event.startAt, reminder, now),
			});
		}
	}

	/** 参加予定の人と興味がある人に、イベントの変更を知らせる */
	@bindThis
	public async notifyParticipants(eventId: MiEvent['id'], reason: Exclude<typeof eventNotificationReasons[number], 'reminder'>, actorId: MiUser['id']): Promise<void> {
		const participations = await this.eventParticipationsRepository.find({
			select: { id: true, userId: true },
			where: { eventId, userId: Not(actorId), user: { host: IsNull() } },
		});
		for (const { userId } of participations) {
			this.notificationService.createNotification(userId, 'event', { eventId, reason });
		}
	}

	/** 知らせる日時になった人に、開催が近いことを知らせる */
	@bindThis
	public async sendDueReminders(now = new Date()): Promise<void> {
		while (true) {
			const due = await this.eventParticipationsRepository.find({
				where: { nextReminderAt: LessThanOrEqual(now) },
				relations: { event: true, user: true },
				order: { nextReminderAt: 'ASC' },
				take: REMINDER_BATCH_SIZE,
			});

			for (const participation of due) {
				const { event, user, nextReminderAt } = participation;
				if (event == null || user == null || nextReminderAt == null) continue;

				// 先に次の日時へ進め、進められたときだけ知らせる。処理が重なっても二重に知らせないため
				const { affected } = await this.eventParticipationsRepository.update({ id: participation.id, nextReminderAt }, {
					nextReminderAt: this.getNextReminderAt(event.startAt, participation.reminder, now),
				});
				if (affected === 0) continue;

				if (user.host != null || event.status !== 'approved' || event.isCancelled) continue;
				if (event.startAt.getTime() + REMINDER_GRACE_PERIOD < now.getTime()) continue;

				this.notificationService.createNotification(user.id, 'event', { eventId: event.id, reason: 'reminder' });
			}

			if (due.length < REMINDER_BATCH_SIZE) break;
		}
	}

	@bindThis
	private getNextReminderAt(startAt: Date, reminder: MiEventParticipation['reminder'], after: Date): Date | null {
		const next = REMINDER_OFFSETS[reminder].map(offset => startAt.getTime() - offset).find(time => time > after.getTime());
		return next == null ? null : new Date(next);
	}
}
