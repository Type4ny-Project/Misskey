/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { DataSource, EntityManager } from 'typeorm';
import { EventParticipationService } from '@/core/EventParticipationService.js';
import type { EventDeliverService } from '@/core/EventDeliverService.js';
import type { IdService } from '@/core/IdService.js';
import type { NotificationService } from '@/core/NotificationService.js';
import type { UserBlockingService } from '@/core/UserBlockingService.js';
import type { EventParticipationsRepository, MiEvent } from '@/models/_.js';
import { MiEventParticipation } from '@/models/EventParticipation.js';
import type { MiLocalUser, MiRemoteUser } from '@/models/User.js';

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
	const service = new EventParticipationService(mock<DataSource>(), participations, mock<IdService>(), notifications, mock<UserBlockingService>(), mock<EventDeliverService>());
	return { service, participations, notifications };
}

function createJoinFixture(event: Partial<MiEvent> = {}) {
	const db = mock<DataSource>();
	const manager = mock<EntityManager>();
	const participations = mock<EventParticipationsRepository>();
	const notifications = mock<NotificationService>();
	const ids = mock<IdService>();
	const blocking = mock<UserBlockingService>();
	const deliver = mock<EventDeliverService>();
	const remoteEvent = {
		id: 'event', uri: 'https://remote.example/events/1', createdById: 'host',
		startAt: new Date('2099-01-01T10:00:00Z'), endAt: null, isCancelled: false, capacity: null,
		remoteGoingCount: null, status: 'approved', ...event,
	} as MiEvent;
	manager.findOne.mockResolvedValue(remoteEvent);
	manager.findOneBy.mockResolvedValue(null);
	manager.countBy.mockResolvedValue(0);
	ids.gen.mockReturnValue('new-id');
	blocking.checkBlocked.mockResolvedValue(false);
	participations.delete.mockResolvedValue({ affected: 1, raw: [] });
	db.transaction.mockImplementation(((run: (entityManager: EntityManager) => Promise<unknown>) => run(manager)) as never);
	const service = new EventParticipationService(db, participations, ids, notifications, blocking, deliver);
	return { service, manager, participations, notifications, ids, blocking, deliver, event: remoteEvent };
}

const localUser = { id: 'user', host: null } as MiLocalUser;
const remoteUser = { id: 'remote-user', host: 'remote.example' } as MiRemoteUser;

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

describe('Event participation', () => {
	test('a local user joining a remote event as going sends Join after the transaction', async () => {
		const { service, manager, deliver, event } = createJoinFixture();
		await service.join(event, localUser, 'going');
		expect(manager.insert).toHaveBeenCalledWith(MiEventParticipation, expect.objectContaining({
			id: 'new-id', status: 'going', reminder: 'hour',
		}));
		expect(deliver.deliverJoin).toHaveBeenCalledExactlyOnceWith(event, localUser, 'new-id');
		expect(deliver.deliverLeave).not.toHaveBeenCalled();
	});

	test('a local user interested in a remote event sends nothing', async () => {
		const { service, deliver, event } = createJoinFixture();
		await service.join(event, localUser, 'interested');
		expect(deliver.deliverJoin).not.toHaveBeenCalled();
		expect(deliver.deliverLeave).not.toHaveBeenCalled();
	});

	test('going to interested sends Leave with the existing participation id', async () => {
		const { service, manager, deliver, event } = createJoinFixture();
		manager.findOneBy.mockResolvedValue({ id: 'old-id', status: 'going', reminder: 'hour' } as MiEventParticipation);
		await service.join(event, localUser, 'interested');
		expect(manager.update).toHaveBeenCalledWith(MiEventParticipation, 'old-id', { status: 'interested' });
		expect(deliver.deliverLeave).toHaveBeenCalledExactlyOnceWith(event, localUser, 'old-id');
		expect(deliver.deliverJoin).not.toHaveBeenCalled();
	});

	test('re-joining from interested replaces the row with a new id and keeps the reminder', async () => {
		const { service, manager, deliver, event } = createJoinFixture();
		manager.findOneBy.mockResolvedValue({ id: 'old-id', status: 'interested', reminder: 'both' } as MiEventParticipation);
		await service.join(event, localUser, 'going');
		expect(manager.delete).toHaveBeenCalledWith(MiEventParticipation, 'old-id');
		expect(manager.insert).toHaveBeenCalledWith(MiEventParticipation, expect.objectContaining({
			id: 'new-id', status: 'going', reminder: 'both',
		}));
		expect(deliver.deliverJoin).toHaveBeenCalledExactlyOnceWith(event, localUser, 'new-id');
	});

	test('no delivery when the status does not change', async () => {
		const { service, manager, deliver, event } = createJoinFixture();
		manager.findOneBy.mockResolvedValue({ id: 'old-id', status: 'going', reminder: 'hour' } as MiEventParticipation);
		await service.join(event, localUser, 'going');
		expect(manager.update).not.toHaveBeenCalled();
		expect(manager.insert).not.toHaveBeenCalled();
		expect(deliver.deliverJoin).not.toHaveBeenCalled();
		expect(deliver.deliverLeave).not.toHaveBeenCalled();
	});

	test('a remote user joining gets no reminder and sends nothing', async () => {
		const { service, manager, deliver, event } = createJoinFixture();
		await service.join(event, remoteUser, 'going');
		expect(manager.insert).toHaveBeenCalledWith(MiEventParticipation, expect.objectContaining({
			status: 'going', reminder: 'none', nextReminderAt: null,
		}));
		expect(deliver.deliverJoin).not.toHaveBeenCalled();
	});

	test.each([
		{ local: 1, remote: 5, capacity: 3 },
		{ local: 5, remote: 2, capacity: 3 },
	])('a remote event is full using the larger of local and remote counts (local $local, remote $remote)', async ({ local, remote, capacity }) => {
		const { service, manager, deliver, event } = createJoinFixture({ capacity, remoteGoingCount: remote });
		manager.countBy.mockResolvedValue(local);
		await expect(service.join(event, localUser, 'going')).rejects.toBeInstanceOf(EventParticipationService.EventFullError);
		expect(manager.insert).not.toHaveBeenCalled();
		expect(deliver.deliverJoin).not.toHaveBeenCalled();
	});

	test('a remote event has room when both counts are below the capacity', async () => {
		const { service, manager, deliver, event } = createJoinFixture({ capacity: 3, remoteGoingCount: 1 });
		manager.countBy.mockResolvedValue(1);
		await service.join(event, localUser, 'going');
		expect(manager.insert).toHaveBeenCalled();
		expect(deliver.deliverJoin).toHaveBeenCalled();
	});

	test('leaving a remote event as a local going user sends Leave', async () => {
		const { service, participations, deliver, event } = createJoinFixture();
		participations.findOneBy.mockResolvedValue({ id: 'old-id', status: 'going' } as MiEventParticipation);
		await service.leave(event, localUser);
		expect(participations.delete).toHaveBeenCalledWith({ id: 'old-id' });
		expect(deliver.deliverLeave).toHaveBeenCalledExactlyOnceWith(event, localUser, 'old-id');
	});

	test.each([
		{ status: 'interested', host: null, affected: 1 },
		{ status: 'going', host: 'remote.example', affected: 1 },
		{ status: 'going', host: null, affected: 0 },
	])('leaving sends nothing when the row is not a local going participation that was deleted (%j)', async ({ status, host, affected }) => {
		const { service, participations, deliver, event } = createJoinFixture();
		participations.findOneBy.mockResolvedValue({ id: 'old-id', status, user: { host } } as MiEventParticipation);
		participations.delete.mockResolvedValue({ affected, raw: [] });
		await service.leave(event, host == null ? localUser : remoteUser);
		expect(deliver.deliverLeave).not.toHaveBeenCalled();
	});

	test('removeRejected deletes the going participation and notifies once', async () => {
		const { service, participations, notifications, event } = createJoinFixture();
		participations.delete.mockResolvedValueOnce({ affected: 1, raw: [] });
		participations.delete.mockResolvedValue({ affected: 0, raw: [] });
		await service.removeRejected(event, 'user');
		expect(participations.delete).toHaveBeenCalledWith({ eventId: 'event', userId: 'user', status: 'going' });
		expect(notifications.createNotification).toHaveBeenCalledExactlyOnceWith('user', 'event', { eventId: 'event', reason: 'rejected' });

		await service.removeRejected(event, 'user');
		expect(notifications.createNotification).toHaveBeenCalledTimes(1);
	});
});
