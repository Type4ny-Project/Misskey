/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { Config } from '@/config.js';
import { EventDeliverService } from '@/core/EventDeliverService.js';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import type { ApDeliverManagerService } from '@/core/activitypub/ApDeliverManagerService.js';
import type { IJoin } from '@/core/activitypub/type.js';
import type { ChannelsRepository, DriveFilesRepository, EventParticipationsRepository, MiMeta, UsersRepository } from '@/models/_.js';
import type { MiChannel } from '@/models/Channel.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { MiEvent } from '@/models/Event.js';
import type { MiEventParticipation } from '@/models/EventParticipation.js';
import type { MiLocalUser, MiRemoteUser, MiUser } from '@/models/User.js';

function makeEvent(overrides: Partial<MiEvent> = {}): MiEvent {
	return {
		id: 'event1',
		uri: null,
		remoteGoingCount: null,
		title: 'Event',
		startAt: new Date('2026-10-04T10:00:00Z'),
		endAt: new Date('2026-10-04T11:00:00Z'),
		isAllDay: false,
		isOnline: false,
		place: null,
		description: null,
		url: null,
		color: null,
		tags: [],
		imageId: null,
		image: null,
		capacity: null,
		isCancelled: false,
		isListed: true,
		localOnly: false,
		createdById: 'creator',
		createdBy: null,
		status: 'approved',
		approvedById: null,
		approvedBy: null,
		channelId: null,
		channel: null,
		createdAt: new Date('2026-10-01T00:00:00Z'),
		updatedAt: new Date('2026-10-02T00:00:00Z'),
		...overrides,
	};
}

function createFixture() {
	const config = { url: 'https://local.example' } as Config;
	const meta = { federation: 'all' } as MiMeta;
	const channels = mock<ChannelsRepository>();
	const participations = mock<EventParticipationsRepository>();
	const users = mock<UsersRepository>();
	const driveFiles = mock<DriveFilesRepository>();
	users.findOneBy.mockResolvedValue({ id: 'creator', host: null } as MiUser);
	participations.find.mockResolvedValue([]);
	participations.countBy.mockResolvedValue(0);

	const renderer = Object.assign(Object.create(ApRendererService.prototype), {
		config,
		driveFilesRepository: driveFiles,
		eventParticipationsRepository: participations,
		userEntityService: { genLocalUserUri: (id: string) => `https://local.example/users/${id}` },
		driveFileEntityService: { getPublicUrl: (file: MiDriveFile) => `https://local.example/files/${file.id}` },
		apMfmService: { getNoteHtml: ({ text }: { text?: string | null }) => ({ content: `<p>${text}</p>`, noMisskeyContent: false }) },
	}) as ApRendererService;

	const deliverManager = mock<ApDeliverManagerService>();
	const manager = {
		addFollowersRecipe: vi.fn(),
		addDirectRecipe: vi.fn(),
		execute: vi.fn(async () => {}),
	};
	deliverManager.createDeliverManager.mockReturnValue(manager as any);
	deliverManager.deliverToUser.mockResolvedValue(undefined);

	const service = new EventDeliverService(config, meta, channels, participations, users, renderer, deliverManager);
	return { service, meta, channels, participations, users, driveFiles, deliverManager, manager };
}

function deliveredActivity(deliverManager: ReturnType<typeof createFixture>['deliverManager']) {
	return deliverManager.createDeliverManager.mock.calls[0][1]!;
}

describe('Event federation eligibility', () => {
	test('federates an approved, listed, local event', async () => {
		const { service, channels } = createFixture();
		expect(await service.isFederated(makeEvent())).toBe(true);
		expect(channels.findOneBy).not.toHaveBeenCalled();
	});

	test.each([
		['rejected', { status: 'rejected' as const }],
		['unlisted', { isListed: false }],
		['local only', { localOnly: true }],
		['remote', { uri: 'https://remote.example/events/1' }],
	])('does not federate a %s event', async (_, overrides) => {
		const { service } = createFixture();
		expect(await service.isFederated(makeEvent(overrides))).toBe(false);
	});

	test('does not federate when federation is disabled', async () => {
		const { service, meta } = createFixture();
		meta.federation = 'none';
		expect(await service.isFederated(makeEvent())).toBe(false);
	});

	test.each([
		['unlisted', { isUnlisted: true, isLocalOnly: false }],
		['local only', { isUnlisted: false, isLocalOnly: true }],
	])('does not federate an event in a channel that is %s', async (_, channel) => {
		const { service, channels } = createFixture();
		channels.findOneBy.mockResolvedValue({ id: 'channel1', ...channel } as MiChannel);
		expect(await service.isFederated(makeEvent({ channelId: 'channel1' }))).toBe(false);
		expect(channels.findOneBy).toHaveBeenCalledWith({ id: 'channel1' });
	});

	test('federates an event in a listed channel', async () => {
		const { service, channels } = createFixture();
		channels.findOneBy.mockResolvedValue({ id: 'channel1', isUnlisted: false } as MiChannel);
		expect(await service.isFederated(makeEvent({ channelId: 'channel1' }))).toBe(true);
	});
});

describe('Event change delivery', () => {
	test.each([
		{ label: 'create', before: null, after: makeEvent(), type: 'Create', objectType: 'Event' },
		{ label: 'update', before: makeEvent({ title: 'old' }), after: makeEvent({ title: 'new' }), type: 'Update', objectType: 'Event' },
		{ label: 'delete', before: makeEvent(), after: null, type: 'Delete', objectType: 'Tombstone' },
		{ label: 'hide', before: makeEvent(), after: makeEvent({ status: 'rejected' as const }), type: 'Delete', objectType: 'Tombstone' },
		{ label: 'make local only', before: makeEvent(), after: makeEvent({ localOnly: true }), type: 'Delete', objectType: 'Tombstone' },
		{ label: 'publish', before: makeEvent({ status: 'rejected' as const }), after: makeEvent(), type: 'Create', objectType: 'Event' },
	])('sends $type on $label', async ({ before, after, type, objectType }) => {
		const { service, deliverManager, manager } = createFixture();
		await service.deliverChange(before, after);
		expect(deliverManager.createDeliverManager).toHaveBeenCalledOnce();
		const activity = deliveredActivity(deliverManager);
		expect(activity.type).toBe(type);
		expect((activity.object as any).type).toBe(objectType);
		expect(manager.execute).toHaveBeenCalledOnce();
	});

	test.each([
		{ label: 'create hidden', before: null, after: makeEvent({ status: 'rejected' as const }) },
		{ label: 'hide hidden', before: makeEvent({ status: 'rejected' as const }), after: null },
		{ label: 'update unlisted', before: makeEvent({ isListed: false }), after: makeEvent({ isListed: false, title: 'new' }) },
	])('sends nothing on $label', async ({ before, after }) => {
		const { service, deliverManager } = createFixture();
		await service.deliverChange(before, after);
		expect(deliverManager.createDeliverManager).not.toHaveBeenCalled();
	});

	test('delete uses the tombstone of the event URI', async () => {
		const { service, deliverManager } = createFixture();
		await service.deliverChange(makeEvent(), null);
		expect(deliveredActivity(deliverManager).object).toEqual({
			id: 'https://local.example/events/event1',
			type: 'Tombstone',
		});
	});

	test('uses the creator as actor even when a moderator changed the event', async () => {
		const { service, deliverManager } = createFixture();
		await service.deliverChange(makeEvent(), makeEvent({ title: 'moderated', approvedById: 'moderator' }));
		expect(deliverManager.createDeliverManager.mock.calls[0][0]).toEqual({ id: 'creator', host: null });
		expect(deliveredActivity(deliverManager).actor).toBe('https://local.example/users/creator');

		const second = createFixture();
		await second.service.deliverChange(makeEvent({ approvedById: 'moderator' }), null);
		expect(second.deliverManager.createDeliverManager.mock.calls[0][0]).toEqual({ id: 'creator', host: null });
		expect(deliveredActivity(second.deliverManager).actor).toBe('https://local.example/users/creator');
	});

	test('delivers to followers and remote participants only', async () => {
		const { service, participations, manager } = createFixture();
		participations.find.mockResolvedValue([
			{ user: { id: 'remote1', host: 'remote.example' } },
			{ user: { id: 'local2', host: null } },
			{ user: null },
		] as MiEventParticipation[]);
		await service.deliverChange(null, makeEvent());
		expect(manager.addFollowersRecipe).toHaveBeenCalledOnce();
		expect(manager.addDirectRecipe).toHaveBeenCalledOnce();
		expect(manager.addDirectRecipe).toHaveBeenCalledWith({ id: 'remote1', host: 'remote.example' });
		expect(manager.execute).toHaveBeenCalledOnce();
	});
});

describe('Event rendering', () => {
	test('renders fields and omits endTime and capacity when unset', async () => {
		const { service, deliverManager, participations, driveFiles } = createFixture();
		participations.countBy.mockResolvedValue(3);
		driveFiles.findOneBy.mockResolvedValue(null);
		const event = makeEvent({
			title: 'My event',
			description: 'Hello MFM',
			place: 'Tokyo',
			isOnline: true,
			isAllDay: true,
			isCancelled: true,
			endAt: null,
			capacity: null,
			tags: ['music', 'tech'],
			url: 'https://example.com/event',
		});
		await service.deliverChange(null, event);
		const object = deliveredActivity(deliverManager).object as any;
		expect(object).toMatchObject({
			type: 'Event',
			id: 'https://local.example/events/event1',
			attributedTo: 'https://local.example/users/creator',
			name: 'My event',
			content: '<p>Hello MFM</p>',
			_misskey_content: 'My event\n\nHello MFM',
			_misskey_eventDescription: 'Hello MFM',
			startTime: '2026-10-04T10:00:00.000Z',
			_misskey_isAllDay: true,
			location: { type: 'Place', name: 'Tokyo' },
			isOnline: true,
			'ical:status': 'CANCELLED',
			participantCount: 3,
			joinMode: 'free',
			url: 'https://local.example/events/event1',
			published: '2026-10-01T00:00:00.000Z',
			updated: '2026-10-02T00:00:00.000Z',
			to: ['https://www.w3.org/ns/activitystreams#Public'],
			cc: ['https://local.example/users/creator/followers'],
		});
		expect(object).not.toHaveProperty('endTime');
		expect(object).not.toHaveProperty('maximumAttendeeCapacity');
		expect(object.tag).toEqual([
			{ type: 'Hashtag', href: 'https://local.example/tags/music', name: '#music' },
			{ type: 'Hashtag', href: 'https://local.example/tags/tech', name: '#tech' },
		]);
		expect(object.attachment).toContainEqual({ type: 'Link', name: 'URL', href: 'https://example.com/event' });
	});

	test('includes endTime and capacity when set', async () => {
		const { service, deliverManager } = createFixture();
		await service.deliverChange(null, makeEvent({
			endAt: new Date('2026-10-04T12:00:00Z'),
			capacity: 50,
		}));
		const object = deliveredActivity(deliverManager).object as any;
		expect(object.endTime).toBe('2026-10-04T12:00:00.000Z');
		expect(object.maximumAttendeeCapacity).toBe(50);
		expect(object['ical:status']).toBe('CONFIRMED');
		expect(object).not.toHaveProperty('content');
		expect(object).not.toHaveProperty('_misskey_eventDescription');
		expect(object).not.toHaveProperty('location');
	});

	test('does not attach a sensitive image', async () => {
		const { service, deliverManager, driveFiles } = createFixture();
		driveFiles.findOneBy.mockResolvedValue({
			id: 'image1',
			type: 'image/png',
			webpublicType: null,
			isSensitive: true,
			comment: null,
			properties: null,
		} as unknown as MiDriveFile);
		await service.deliverChange(null, makeEvent({ imageId: 'image1' }));
		const object = deliveredActivity(deliverManager).object as any;
		expect(object.attachment).toEqual([]);
	});

	test('attaches a non-sensitive image as a Document', async () => {
		const { service, deliverManager, driveFiles } = createFixture();
		driveFiles.findOneBy.mockResolvedValue({
			id: 'image1',
			type: 'image/png',
			webpublicType: null,
			isSensitive: false,
			comment: 'photo',
			properties: { width: 100, height: 50 },
		} as unknown as MiDriveFile);
		await service.deliverChange(null, makeEvent({ imageId: 'image1' }));
		const object = deliveredActivity(deliverManager).object as any;
		expect(object.attachment).toEqual([{
			type: 'Document',
			mediaType: 'image/png',
			url: 'https://local.example/files/image1',
			name: 'photo',
			width: 100,
			height: 50,
			sensitive: false,
		}]);
	});
});

describe('Event participation delivery', () => {
	test('renders Join and Leave with participation ids', async () => {
		const { service, deliverManager, users } = createFixture();
		users.findOneBy.mockResolvedValue({ id: 'remoteCreator', host: 'remote.example' } as MiRemoteUser);
		const event = makeEvent({ uri: 'https://remote.example/events/1', createdById: 'remoteCreator' });
		const user = { id: 'localUser', host: null } as MiLocalUser;

		await service.deliverJoin(event, user, 'participation1');
		expect(deliverManager.deliverToUser).toHaveBeenCalledWith(
			{ id: 'localUser', host: null },
			expect.objectContaining({
				type: 'Join',
				id: 'https://local.example/event-participations/participation1',
				actor: 'https://local.example/users/localUser',
				object: 'https://remote.example/events/1',
			}),
			{ id: 'remoteCreator', host: 'remote.example' },
		);

		await service.deliverLeave(event, user, 'participation1');
		expect(deliverManager.deliverToUser).toHaveBeenLastCalledWith(
			{ id: 'localUser', host: null },
			expect.objectContaining({
				type: 'Leave',
				id: 'https://local.example/event-participations/participation1/leave',
				actor: 'https://local.example/users/localUser',
				object: 'https://remote.example/events/1',
			}),
			{ id: 'remoteCreator', host: 'remote.example' },
		);
	});

	test('does not deliver Join or Leave for a local event', async () => {
		const { service, deliverManager } = createFixture();
		const user = { id: 'localUser', host: null } as MiLocalUser;
		await service.deliverJoin(makeEvent(), user, 'participation1');
		await service.deliverLeave(makeEvent(), user, 'participation1');
		expect(deliverManager.deliverToUser).not.toHaveBeenCalled();
	});

	test('replyToJoin embeds only the Join fields and replies as the local creator', async () => {
		const { service, deliverManager } = createFixture();
		const remote = { id: 'remoteUser', host: 'remote.example' } as MiRemoteUser;
		const activity = {
			type: 'Join',
			id: 'https://remote.example/event-participations/1',
			actor: 'https://remote.example/users/remoteUser',
			object: 'https://local.example/events/event1',
			to: ['https://www.w3.org/ns/activitystreams#Public'],
			unexpected: 'value',
		} as unknown as IJoin;

		await service.replyToJoin(makeEvent(), remote, activity, true);
		expect(deliverManager.deliverToUser).toHaveBeenCalledWith(
			{ id: 'creator', host: null },
			expect.objectContaining({
				type: 'Accept',
				actor: 'https://local.example/users/creator',
				object: {
					type: 'Join',
					id: activity.id,
					actor: activity.actor,
					object: activity.object,
				},
			}),
			remote,
		);
	});
});
