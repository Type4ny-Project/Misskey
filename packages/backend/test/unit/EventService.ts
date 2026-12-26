/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { EventService } from '@/core/EventService.js';
import type { EventEntityService } from '@/core/entities/EventEntityService.js';
import type { EventDeliverService } from '@/core/EventDeliverService.js';
import type { EventParticipationService } from '@/core/EventParticipationService.js';
import type { ChannelService } from '@/core/ChannelService.js';
import type { IdService } from '@/core/IdService.js';
import type { ModerationLogService } from '@/core/ModerationLogService.js';
import { DEFAULT_POLICIES, type RoleService } from '@/core/RoleService.js';
import type { EventsRepository, ChannelsRepository, DriveFilesRepository, MiEvent } from '@/models/_.js';
import type { MiLocalUser } from '@/models/User.js';
import CreateEvent from '@/server/api/endpoints/events/create.js';
import UpdateEvent from '@/server/api/endpoints/events/update.js';

const startAt = new Date('2026-10-04T10:00:00Z');
const endAt = new Date('2026-10-04T11:00:00Z');
const user = { id: 'creator' } as MiLocalUser;

function createFixture() {
	const events = mock<EventsRepository>();
	const roles = mock<RoleService>();
	const ids = mock<IdService>();
	const channels = mock<ChannelsRepository>();
	const channelService = mock<ChannelService>();
	const driveFiles = mock<DriveFilesRepository>();
	const deliver = mock<EventDeliverService>();
	const participation = mock<EventParticipationService>();
	const moderationLog = mock<ModerationLogService>();
	const entity = mock<EventEntityService>();
	const event = { id: 'event', createdById: user.id, startAt, endAt } as MiEvent;
	events.findOneBy.mockResolvedValue(event);
	events.findOneByOrFail.mockResolvedValue(event);
	events.countBy.mockResolvedValue(0);
	events.insertOne.mockResolvedValue(event);
	events.update.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });
	roles.isModerator.mockResolvedValue(false);
	roles.getUserPolicies.mockResolvedValue({ ...DEFAULT_POLICIES });
	ids.gen.mockReturnValue('event');
	const service = new EventService(events, channels, driveFiles, channelService, deliver, participation, ids, roles, moderationLog);
	return { events, service, entity, roles, event, channels, channelService, moderationLog, driveFiles, deliver, participation };
}

describe('Event time range validation', () => {
	test('create rejects an end before the start as an API error without saving', async () => {
		const { service, events, entity } = createFixture();
		const endpoint = new CreateEvent(entity, service);
		await expect(endpoint.exec({ title: 'Event', startAt: endAt.getTime(), endAt: startAt.getTime() }, user, null))
			.rejects.toMatchObject({ code: 'INVALID_EVENT_TIME_RANGE' });
		expect(events.insertOne).not.toHaveBeenCalled();
	});

	test.each([
		{ startAt: endAt.getTime() + 1 },
		{ endAt: startAt.getTime() - 1 },
		{ startAt: endAt.getTime(), endAt: startAt.getTime() },
	])('update checks the resulting range for %j without saving', async params => {
		const { service, events, entity } = createFixture();
		const endpoint = new UpdateEvent(service, entity);
		await expect(endpoint.exec({ eventId: 'event', ...params }, user, null))
			.rejects.toMatchObject({ code: 'INVALID_EVENT_TIME_RANGE' });
		expect(events.update).not.toHaveBeenCalled();
	});

	test.each([undefined, null, startAt, endAt])('create allows an omitted end, no end, an equal end, or a later end (%s)', async end => {
		const { service, events } = createFixture();
		await service.create({ user, title: 'Event', startAt, endAt: end });
		expect(events.insertOne).toHaveBeenCalledWith(expect.objectContaining({ startAt, endAt: end ?? null }));
	});

	test.each([
		{ startAt: endAt },
		{ endAt: null, startAt: new Date(endAt.getTime() + 1) },
		{ title: 'Updated title' },
	])('update allows an equal end, clearing the end, or leaving dates unchanged (%j)', async params => {
		const { service, events } = createFixture();
		await service.update(user, 'event', params);
		expect(events.update).toHaveBeenCalledWith('event', expect.objectContaining(params));
	});
});

describe('Event daily creation limit', () => {
	test.each([
		{ limit: 2, count: 2, allowed: false },
		{ limit: 10, count: 5, allowed: true },
		{ limit: 0, count: 0, allowed: false },
	])('applies a role limit of $limit with $count events today', async ({ limit, count, allowed }) => {
		const { service, events, roles } = createFixture();
		roles.getUserPolicies.mockResolvedValue({ ...DEFAULT_POLICIES, eventCreationDailyLimit: limit });
		events.countBy.mockResolvedValue(count);
		const operation = service.create({ user, title: 'Event', startAt });
		if (allowed) {
			await operation;
			expect(events.insertOne).toHaveBeenCalled();
		} else {
			await expect(operation).rejects.toBeInstanceOf(EventService.TooManyEventsError);
			expect(events.insertOne).not.toHaveBeenCalled();
		}
	});
});

describe('Event publication and moderation', () => {
	const moderator = { id: 'moderator' } as MiLocalUser;

	test('publishes a new event without approval', async () => {
		const { service, events } = createFixture();
		await service.create({ user, title: 'Event', startAt });
		expect(events.insertOne).toHaveBeenCalledWith(expect.objectContaining({ status: 'approved' }));
	});

	test.each(['approved', 'rejected', 'pending'] as const)('keeps the %s status when the host edits the event', async status => {
		const { service, events, event } = createFixture();
		event.status = status;
		await service.update(user, 'event', { title: 'Updated' });
		expect(events.update).toHaveBeenCalledWith('event', expect.not.objectContaining({ status: expect.anything() }));
	});

	test('a moderator can hide, publish and delete an event, and each action is logged', async () => {
		const { service, events, roles, event, moderationLog } = createFixture();
		roles.isModerator.mockResolvedValue(true);
		event.status = 'approved';
		await service.reject(moderator, 'event');
		expect(events.update).toHaveBeenLastCalledWith({ id: 'event' }, expect.objectContaining({ status: 'rejected', approvedById: moderator.id }));
		await service.approve(moderator, 'event');
		expect(events.update).toHaveBeenLastCalledWith({ id: 'event' }, expect.objectContaining({ status: 'approved' }));
		await service.delete(moderator, 'event');
		expect(moderationLog.log.mock.calls.map(call => call[1])).toEqual(['hideEvent', 'publishEvent', 'deleteEvent']);
	});

	test('a host who manages the channel cannot undo or take over a moderator action', async () => {
		const { service, events, event, channels, channelService } = createFixture();
		event.status = 'rejected';
		event.approvedById = moderator.id;
		event.channelId = 'channel';
		channels.findOneBy.mockResolvedValue({ id: 'channel' } as never);
		channelService.canEditChannel.mockResolvedValue(true);
		await service.reject(user, 'event');
		await expect(service.approve(user, 'event')).rejects.toBeInstanceOf(EventService.AccessDeniedError);
		expect(events.update).not.toHaveBeenCalled();
	});

	test('a channel manager can undo their own action', async () => {
		const { service, events, event, channels, channelService } = createFixture();
		event.status = 'rejected';
		event.approvedById = user.id;
		event.channelId = 'channel';
		channels.findOneBy.mockResolvedValue({ id: 'channel' } as never);
		channelService.canEditChannel.mockResolvedValue(true);
		await service.approve(user, 'event');
		expect(events.update).toHaveBeenCalledWith(
			{ id: 'event', status: 'rejected', approvedById: user.id },
			expect.objectContaining({ status: 'approved' }),
		);
	});

	test('a channel manager does not overwrite a status that changed after the permission check', async () => {
		const { service, events, event, channels, channelService } = createFixture();
		event.status = 'approved';
		event.channelId = 'channel';
		channels.findOneBy.mockResolvedValue({ id: 'channel' } as never);
		channelService.canEditChannel.mockResolvedValue(true);
		events.update.mockResolvedValue({ affected: 0, raw: [], generatedMaps: [] });
		await expect(service.reject(user, 'event')).rejects.toBeInstanceOf(EventService.AccessDeniedError);
	});
});

describe('Event participation side effects', () => {
	test('notifies participants only when the schedule actually changes', async () => {
		const { service, events, event, participation } = createFixture();
		event.status = 'approved';
		await service.update(user, 'event', { title: 'Updated', startAt: new Date(startAt), endAt: new Date(endAt) });
		expect(participation.reschedule).not.toHaveBeenCalled();
		expect(participation.notifyParticipants).not.toHaveBeenCalled();

		events.findOneByOrFail.mockResolvedValue({ ...event, startAt: new Date(startAt.getTime() - 1000) });
		await service.update(user, 'event', { startAt: new Date(startAt.getTime() - 1000) });
		expect(participation.reschedule).toHaveBeenCalledTimes(1);
		expect(participation.notifyParticipants).toHaveBeenCalledWith('event', 'rescheduled', user.id);
	});

	test('only the host can cancel, and moderators cannot', async () => {
		const { service, events, roles } = createFixture();
		roles.isModerator.mockResolvedValue(true);
		await expect(service.setCancelled({ id: 'moderator' } as MiLocalUser, 'event', true)).rejects.toBeInstanceOf(EventService.AccessDeniedError);
		expect(events.update).not.toHaveBeenCalled();
	});

	test('does not notify again when the event is already cancelled', async () => {
		const { service, events, event, participation } = createFixture();
		event.status = 'approved';
		await service.setCancelled(user, 'event', true);
		expect(participation.notifyParticipants).toHaveBeenCalledWith('event', 'cancelled', user.id);

		participation.notifyParticipants.mockClear();
		events.update.mockResolvedValue({ affected: 0, raw: [], generatedMaps: [] });
		await service.setCancelled(user, 'event', true);
		expect(participation.notifyParticipants).not.toHaveBeenCalled();
	});

	test('rejects an image that the user does not own', async () => {
		const { service, events, driveFiles } = createFixture();
		driveFiles.findOneBy.mockResolvedValue(null);
		await expect(service.create({ user, title: 'Event', startAt, imageId: 'file' })).rejects.toBeInstanceOf(EventService.NoSuchImageError);
		expect(events.insertOne).not.toHaveBeenCalled();
	});
});

describe('Event federation delivery', () => {
	const moderator = { id: 'moderator' } as MiLocalUser;

	test('creating an event delivers it with no previous state', async () => {
		const { service, deliver } = createFixture();
		await service.create({ user, title: 'Event', startAt });
		expect(deliver.deliverChange).toHaveBeenCalledExactlyOnceWith(null, expect.objectContaining({ id: 'event' }));
	});

	test('updating an event delivers the before and after states', async () => {
		const { service, events, event, deliver } = createFixture();
		const updated = { ...event, title: 'Updated' };
		events.findOneByOrFail.mockResolvedValue(updated);
		await service.update(user, 'event', { title: 'Updated' });
		expect(deliver.deliverChange).toHaveBeenCalledExactlyOnceWith(event, updated);
	});

	test('cancelling and resuming deliver the before and after states', async () => {
		const { service, events, event, deliver } = createFixture();
		event.status = 'approved';
		const cancelled = { ...event, isCancelled: true };
		events.findOneByOrFail.mockResolvedValue(cancelled);
		await service.setCancelled(user, 'event', true);
		expect(deliver.deliverChange).toHaveBeenLastCalledWith(event, cancelled);

		const resumed = { ...cancelled, isCancelled: false };
		events.findOneBy.mockResolvedValue(cancelled);
		events.findOneByOrFail.mockResolvedValue(resumed);
		await service.setCancelled(user, 'event', false);
		expect(deliver.deliverChange).toHaveBeenLastCalledWith(cancelled, resumed);
	});

	test('hiding and publishing deliver the before and after states', async () => {
		const { service, events, roles, event, deliver } = createFixture();
		roles.isModerator.mockResolvedValue(true);
		event.status = 'approved';
		const hidden = { ...event, status: 'rejected' as const };
		events.findOneByOrFail.mockResolvedValue(hidden);
		await service.reject(moderator, 'event');
		expect(deliver.deliverChange).toHaveBeenLastCalledWith(event, hidden);

		const published = { ...hidden, status: 'approved' as const };
		events.findOneBy.mockResolvedValue(hidden);
		events.findOneByOrFail.mockResolvedValue(published);
		await service.approve(moderator, 'event');
		expect(deliver.deliverChange).toHaveBeenLastCalledWith(hidden, published);
	});

	test('deleting an event delivers it with no new state', async () => {
		const { service, event, deliver } = createFixture();
		await service.delete(user, 'event');
		expect(deliver.deliverChange).toHaveBeenCalledExactlyOnceWith(event, null);
	});

	test('updating a remote event is refused and mapped to an API error', async () => {
		const { service, entity, events, event, deliver } = createFixture();
		event.uri = 'https://remote.example/events/1';
		await expect(service.update(user, 'event', { title: 'Updated' })).rejects.toBeInstanceOf(EventService.AccessDeniedError);
		expect(events.update).not.toHaveBeenCalled();
		expect(deliver.deliverChange).not.toHaveBeenCalled();

		const endpoint = new UpdateEvent(service, entity);
		await expect(endpoint.exec({ eventId: 'event', title: 'Updated' }, user, null)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
	});
});
