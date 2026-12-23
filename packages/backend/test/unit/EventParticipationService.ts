/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { DataSource } from 'typeorm';
import { EventParticipationService } from '@/core/EventParticipationService.js';
import type { IdService } from '@/core/IdService.js';
import type { NotificationService } from '@/core/NotificationService.js';
import type { UserBlockingService } from '@/core/UserBlockingService.js';
import type { EventParticipationsRepository, MiEvent } from '@/models/_.js';
import type { MiEventParticipation } from '@/models/EventParticipation.js';
import type { MiLocalUser } from '@/models/User.js';

const MINUTE = 1000 * 60;
const HOUR = MINUTE * 60;
const now = new Date('2026-10-04T10:00:00Z');
const at = (offset: number) => new Date(now.getTime() + offset);

function createFixture(startsIn: number, reminder: MiEventParticipation['reminder'], event: Partial<MiEvent> = {}, host: string | null = null) {
	const participations = mock<EventParticipationsRepository>();
	const notifications = mock<NotificationService>();
	participations.find.mockResolvedValueOnce([{
		id: 'participation', reminder, nextReminderAt: now,
		event: { id: 'event', status: 'approved', isCancelled: false, startAt: at(startsIn), endAt: null, ...event },
		user: { id: 'user', host },
	} as MiEventParticipation]);
	participations.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
	const service = new EventParticipationService(mock<DataSource>(), participations, mock<IdService>(), notifications, mock<UserBlockingService>());
	return { service, participations, notifications };
}

describe('Event reminders', () => {
	test.each([
		{ reminder: 'both' as const, startsIn: HOUR * 24, next: at(HOUR * 23) },
		{ reminder: 'both' as const, startsIn: HOUR, next: null },
		{ reminder: 'hour' as const, startsIn: HOUR, next: null },
		{ reminder: 'start' as const, startsIn: 0, next: null },
	])('reminds once and schedules the next reminder ($reminder, $startsIn)', async ({ reminder, startsIn, next }) => {
		const { service, participations, notifications } = createFixture(startsIn, reminder);
		await service.sendDueReminders(now);
		expect(participations.update).toHaveBeenCalledWith({ id: 'participation', nextReminderAt: now }, { nextReminderAt: next });
		expect(notifications.createNotification).toHaveBeenCalledExactlyOnceWith('user', 'event', { eventId: 'event', reason: 'reminder' });
	});

	test('does not remind when another worker has already taken the reminder', async () => {
		const { service, participations, notifications } = createFixture(HOUR, 'hour');
		participations.update.mockResolvedValue({ affected: 0, raw: [], generatedMaps: [] });
		await service.sendDueReminders(now);
		expect(notifications.createNotification).not.toHaveBeenCalled();
	});

	test.each([
		['cancelled', HOUR, { isCancelled: true }, null],
		['hidden', HOUR, { status: 'rejected' as const }, null],
		['started long ago', -HOUR * 2, {}, null],
		['remote user', HOUR, {}, 'remote.example'],
	])('does not remind but still consumes the reminder (%s)', async (_, startsIn, event, host) => {
		const { service, participations, notifications } = createFixture(startsIn, 'hour', event, host);
		await service.sendDueReminders(now);
		expect(participations.update).toHaveBeenCalled();
		expect(notifications.createNotification).not.toHaveBeenCalled();
	});

	test('a changed reminder is scheduled from the start time', async () => {
		const { service, participations } = createFixture(HOUR, 'none');
		const startAt = new Date(Date.now() + HOUR * 48);
		await service.setReminder({ id: 'event', startAt } as MiEvent, { id: 'user' } as MiLocalUser, 'both');
		expect(participations.update).toHaveBeenCalledWith({ eventId: 'event', userId: 'user' }, {
			reminder: 'both',
			nextReminderAt: new Date(startAt.getTime() - HOUR * 24),
		});
	});
});
