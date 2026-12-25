/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { IdService } from '@/core/IdService.js';
import { EventDeliverService } from '@/core/EventDeliverService.js';
import { ApImageService } from '@/core/activitypub/models/ApImageService.js';
import { ApEventService } from '@/core/activitypub/models/ApEventService.js';
import type { IEvent, IJoin } from '@/core/activitypub/type.js';
import type { EventParticipationsRepository, EventsRepository, MiMeta, UserProfilesRepository, UsersRepository } from '@/models/_.js';
import type { MiUser, MiRemoteUser } from '@/models/User.js';

const remoteHost = 'remote.example';

describe('ApEventService', () => {
	let app: TestingModule;
	let service: ApEventService;
	let config: Config;
	let idService: IdService;
	let eventsRepository: EventsRepository;
	let eventParticipationsRepository: EventParticipationsRepository;
	let usersRepository: UsersRepository;
	let userProfilesRepository: UserProfilesRepository;
	let deliverService: {
		isFederated: ReturnType<typeof vi.fn>;
		deliverChange: ReturnType<typeof vi.fn>;
		deliverJoin: ReturnType<typeof vi.fn>;
		deliverLeave: ReturnType<typeof vi.fn>;
		replyToJoin: ReturnType<typeof vi.fn>;
	};
	let imageService: { resolveImage: ReturnType<typeof vi.fn> };

	let meta: MiMeta;
	let localUser: MiUser;
	let remoteActor: MiRemoteUser;

	async function createUser(data: Partial<MiUser>): Promise<MiUser> {
		const user = await usersRepository
			.insert({
				id: idService.gen(),
				...data,
			})
			.then(x => usersRepository.findOneByOrFail(x.identifiers[0]));
		await userProfilesRepository.insert({ userId: user.id });
		return user;
	}

	function createEventObject(actor: MiRemoteUser, overrides: Record<string, unknown> = {}): IEvent {
		return {
			id: `https://${remoteHost}/events/1`,
			type: 'Event',
			attributedTo: actor.uri,
			name: '  Test Event  ',
			startTime: '2099-01-01T10:00:00.000Z',
			endTime: '2099-01-01T11:00:00.000Z',
			to: ['https://www.w3.org/ns/activitystreams#Public'],
			location: { type: 'Place', name: 'Tokyo' },
			source: { mediaType: 'text/x.misskeymarkdown', content: '**Hello**' },
			tag: [{ type: 'Hashtag', name: '#misskey' }],
			attachment: [{ type: 'Link', name: 'URL', href: 'https://example.com/event' }],
			maximumAttendeeCapacity: 10,
			participantCount: 3,
			_misskey_isAllDay: false,
			isOnline: true,
			'ical:status': 'CONFIRMED',
			...overrides,
		} as unknown as IEvent;
	}

	async function createLocalEvent(creator: MiUser, capacity: number | null) {
		const now = new Date();
		return await eventsRepository.insertOne({
			id: idService.gen(),
			uri: null,
			remoteGoingCount: null,
			title: 'Local Event',
			startAt: new Date(now.getTime() + 1000 * 60 * 60 * 24),
			endAt: null,
			isAllDay: false,
			isOnline: false,
			place: null,
			description: null,
			url: null,
			color: null,
			tags: [],
			imageId: null,
			capacity,
			isCancelled: false,
			isListed: true,
			createdById: creator.id,
			status: 'approved',
			approvedById: null,
			channelId: null,
			createdAt: now,
			updatedAt: now,
		});
	}

	beforeAll(async () => {
		deliverService = {
			isFederated: vi.fn().mockResolvedValue(true),
			deliverChange: vi.fn().mockResolvedValue(undefined),
			deliverJoin: vi.fn().mockResolvedValue(undefined),
			deliverLeave: vi.fn().mockResolvedValue(undefined),
			replyToJoin: vi.fn().mockResolvedValue(undefined),
		};
		imageService = {
			resolveImage: vi.fn().mockResolvedValue(null),
		};

		app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
		})
			.overrideProvider(EventDeliverService).useValue(deliverService)
			.overrideProvider(ApImageService).useValue(imageService)
			.compile();

		await app.init();
		app.enableShutdownHooks();

		// テスト用DBの既定値はfederation: 'none'なので、連合を受け取れるようにする
		meta = app.get<MiMeta>(DI.meta);
		meta.federation = 'all';

		service = app.get(ApEventService);
		config = app.get(DI.config);
		idService = app.get(IdService);
		eventsRepository = app.get(DI.eventsRepository);
		eventParticipationsRepository = app.get(DI.eventParticipationsRepository);
		usersRepository = app.get(DI.usersRepository);
		userProfilesRepository = app.get(DI.userProfilesRepository);
	});

	beforeEach(async () => {
		vi.clearAllMocks();
		meta.eventBlockedHosts = [];
		deliverService.isFederated.mockResolvedValue(true);
		deliverService.replyToJoin.mockResolvedValue(undefined);
		imageService.resolveImage.mockResolvedValue(null);
		localUser = await createUser({ username: 'local', usernameLower: 'local' });
		remoteActor = await createUser({
			username: 'alice',
			usernameLower: 'alice',
			host: remoteHost,
			uri: `https://${remoteHost}/users/alice`,
		}) as MiRemoteUser;
	});

	afterEach(async () => {
		await eventParticipationsRepository.createQueryBuilder().delete().execute();
		await eventsRepository.createQueryBuilder().delete().execute();
		await userProfilesRepository.createQueryBuilder().delete().execute();
		await usersRepository.createQueryBuilder().delete().execute();
	});

	afterAll(async () => {
		await app.close();
	});

	describe('createEvent', () => {
		test('creates an event from a valid object and returns the existing one on duplicate', async () => {
			const object = createEventObject(remoteActor);
			const event = await service.createEvent(remoteActor, object);
			expect(event).not.toBeNull();
			expect(event).toMatchObject({
				uri: object.id,
				title: 'Test Event',
				place: 'Tokyo',
				description: '**Hello**',
				url: 'https://example.com/event',
				tags: ['misskey'],
				capacity: 10,
				remoteGoingCount: 3,
				isOnline: true,
				isAllDay: false,
				isCancelled: false,
				status: 'approved',
				createdById: remoteActor.id,
				isListed: true,
			});
			expect(event!.startAt.toISOString()).toBe('2099-01-01T10:00:00.000Z');
			expect(event!.endAt?.toISOString()).toBe('2099-01-01T11:00:00.000Z');

			const duplicate = await service.createEvent(remoteActor, object);
			expect(duplicate?.id).toBe(event!.id);
		});

		test('reads description from _misskey_eventDescription, then source, then content HTML without using _misskey_content', async () => {
			const fromEventDescription = await service.createEvent(remoteActor, createEventObject(remoteActor, {
				id: `https://${remoteHost}/events/desc-1`,
				_misskey_eventDescription: '**Event Description**',
				_misskey_content: 'Title\nignored',
				content: '<p>ignored HTML</p>',
			}));
			expect(fromEventDescription?.description).toBe('**Event Description**');

			const fromSource = await service.createEvent(remoteActor, createEventObject(remoteActor, {
				id: `https://${remoteHost}/events/desc-2`,
				_misskey_content: 'Title\nignored',
				content: '<p>ignored HTML</p>',
			}));
			expect(fromSource?.description).toBe('**Hello**');

			const fromContent = await service.createEvent(remoteActor, createEventObject(remoteActor, {
				id: `https://${remoteHost}/events/desc-3`,
				source: undefined,
				_misskey_content: 'Title\nignored',
				content: '<p>From HTML</p>',
			}));
			expect(fromContent?.description).toBe('From HTML');
		});

		test('rejects an event whose attributedTo is not the actor', async () => {
			const object = createEventObject(remoteActor, {
				attributedTo: `https://${remoteHost}/users/bob`,
			});
			expect(await service.createEvent(remoteActor, object)).toBeNull();
			expect(await eventsRepository.findOneBy({ uri: object.id })).toBeNull();
		});

		test('rejects an event whose id is on another host', async () => {
			const object = createEventObject(remoteActor, {
				id: 'https://other.example/events/2',
			});
			expect(await service.createEvent(remoteActor, object)).toBeNull();
			expect(await eventsRepository.findOneBy({ uri: 'https://other.example/events/2' })).toBeNull();
		});

		test('rejects a non-public event', async () => {
			const object = createEventObject(remoteActor, {
				to: [`https://${remoteHost}/users/alice/followers`],
			});
			expect(await service.createEvent(remoteActor, object)).toBeNull();
		});

		test('refuses an event from an event-blocked host', async () => {
			meta.eventBlockedHosts = [remoteHost];
			const object = createEventObject(remoteActor);
			expect(await service.createEvent(remoteActor, object)).toBeNull();
			expect(await eventsRepository.findOneBy({ uri: object.id })).toBeNull();
		});

		test('refuses an event from a subdomain of an event-blocked host', async () => {
			meta.eventBlockedHosts = [remoteHost.split('.').slice(1).join('.')];
			const object = createEventObject(remoteActor);
			expect(await service.createEvent(remoteActor, object)).toBeNull();
		});

		test('rejects an event without startTime', async () => {
			const object = createEventObject(remoteActor, { startTime: undefined });
			expect(await service.createEvent(remoteActor, object)).toBeNull();
		});

		test('tolerates garbage field types and does not fail when image resolution fails', async () => {
			imageService.resolveImage.mockRejectedValueOnce(new Error('image failed'));
			const object = createEventObject(remoteActor, {
				id: `https://${remoteHost}/events/garbage`,
				name: 'Garbage Event',
				endTime: { bad: true },
				location: 42,
				source: { mediaType: 'text/x.misskeymarkdown', content: 123 },
				_misskey_eventDescription: 123,
				_misskey_content: 'Title\nignored',
				content: null,
				tag: [null, 'str', { type: 'Hashtag', name: 5 }],
				attachment: [
					null,
					5,
					{ type: 'Link', href: 42 },
					{ type: 'Document', mediaType: 'image/png', url: `https://${remoteHost}/img.png`, sensitive: false },
				],
				maximumAttendeeCapacity: '10',
				participantCount: -1,
				_misskey_isAllDay: 'yes',
				isOnline: 'yes',
				'ical:status': 123,
				published: 'not-a-date',
				updated: 42,
				image: { type: 'Image', url: `https://${remoteHost}/fallback.png` },
			});

			const event = await service.createEvent(remoteActor, object);
			expect(event).not.toBeNull();
			expect(event).toMatchObject({
				title: 'Garbage Event',
				endAt: null,
				place: null,
				description: null,
				url: null,
				tags: [],
				capacity: null,
				remoteGoingCount: null,
				isAllDay: false,
				isOnline: false,
				isCancelled: false,
				imageId: null,
			});
		});
	});

	describe('updateEvent', () => {
		test('updates fields while preserving moderator status, approver, listing and author', async () => {
			const object = createEventObject(remoteActor);
			const event = await service.createEvent(remoteActor, object);
			await eventsRepository.update(event!.id, {
				status: 'rejected',
				approvedById: localUser.id,
				isListed: false,
				updatedAt: new Date(Date.now() - 60000),
			});

			const result = await service.updateEvent(remoteActor, createEventObject(remoteActor, {
				name: 'Updated Event',
				updated: new Date(Date.now() - 1000).toISOString(),
			}));
			expect(result.startsWith('ok')).toBe(true);

			const updated = await eventsRepository.findOneByOrFail({ id: event!.id });
			expect(updated.title).toBe('Updated Event');
			expect(updated.status).toBe('rejected');
			expect(updated.approvedById).toBe(localUser.id);
			expect(updated.isListed).toBe(false);
			expect(updated.createdById).toBe(remoteActor.id);
			expect(updated.channelId).toBeNull();
		});

		test('still applies an update to a known event from a host that is now event-blocked', async () => {
			const object = createEventObject(remoteActor);
			const event = await service.createEvent(remoteActor, object);
			meta.eventBlockedHosts = [remoteHost];

			const result = await service.updateEvent(remoteActor, createEventObject(remoteActor, {
				name: 'Updated After Block',
				updated: new Date(Date.now() + 60000).toISOString(),
			}));
			expect(result.startsWith('ok')).toBe(true);

			const updated = await eventsRepository.findOneByOrFail({ id: event!.id });
			expect(updated.title).toBe('Updated After Block');
		});

		test('ignores an update older than the stored updatedAt', async () => {
			const object = createEventObject(remoteActor);
			const event = await service.createEvent(remoteActor, object);
			await eventsRepository.update(event!.id, {
				updatedAt: new Date(Date.now() - 60000),
			});

			const result = await service.updateEvent(remoteActor, createEventObject(remoteActor, {
				name: 'Stale Event',
				updated: new Date(Date.now() - 120000).toISOString(),
			}));
			expect(result.startsWith('skip')).toBe(true);

			const stored = await eventsRepository.findOneByOrFail({ id: event!.id });
			expect(stored.title).toBe('Test Event');
		});
	});

	describe('deleteEvent', () => {
		test('refuses deletion by a non-author and deletes for the author', async () => {
			const object = createEventObject(remoteActor);
			const event = await service.createEvent(remoteActor, object);
			const other = await createUser({
				username: 'bob',
				usernameLower: 'bob',
				host: remoteHost,
				uri: `https://${remoteHost}/users/bob`,
			}) as MiRemoteUser;

			const refused = await service.deleteEvent(other, event!.uri!);
			expect(refused.startsWith('skip')).toBe(true);
			expect(await eventsRepository.findOneBy({ id: event!.id })).not.toBeNull();

			const deleted = await service.deleteEvent(remoteActor, event!.uri!);
			expect(deleted).toBe('ok: event deleted');
			expect(await eventsRepository.findOneBy({ id: event!.id })).toBeNull();
		});
	});

	describe('join', () => {
		test('accepts a join and rejects when the event is full, accepting repeated joins again', async () => {
			const event = await createLocalEvent(localUser, 1);
			const target = `${config.url}/events/${event.id}`;
			const join = {
				type: 'Join',
				id: `${config.url}/event-participations/${idService.gen()}`,
				actor: remoteActor.uri,
				object: target,
			} as unknown as IJoin;

			const accepted = await service.join(remoteActor, join);
			expect(accepted.startsWith('ok')).toBe(true);
			expect(deliverService.replyToJoin).toHaveBeenCalledWith(event, remoteActor, join, true);
			const participation = await eventParticipationsRepository.findOneBy({ eventId: event.id, userId: remoteActor.id });
			expect(participation?.status).toBe('going');

			const repeated = await service.join(remoteActor, join);
			expect(repeated.startsWith('ok')).toBe(true);
			expect(deliverService.replyToJoin).toHaveBeenCalledTimes(2);
			expect(deliverService.replyToJoin).toHaveBeenLastCalledWith(event, remoteActor, join, true);

			const second = await createUser({
				username: 'carol',
				usernameLower: 'carol',
				host: remoteHost,
				uri: `https://${remoteHost}/users/carol`,
			}) as MiRemoteUser;
			const secondJoin = {
				type: 'Join',
				id: `${config.url}/event-participations/${idService.gen()}`,
				actor: second.uri,
				object: target,
			} as unknown as IJoin;

			const rejected = await service.join(second, secondJoin);
			expect(rejected.startsWith('ok')).toBe(true);
			expect(deliverService.replyToJoin).toHaveBeenLastCalledWith(event, second, secondJoin, false);
			expect(await eventParticipationsRepository.findOneBy({ eventId: event.id, userId: second.id })).toBeNull();
		});
	});

	describe('rejectJoin', () => {
		test('refuses a rejection from a host other than the event host', async () => {
			const now = new Date();
			const remoteEvent = await eventsRepository.insertOne({
				id: idService.gen(),
				uri: `https://${remoteHost}/events/remote-1`,
				remoteGoingCount: null,
				title: 'Remote Event',
				startAt: new Date(now.getTime() + 1000 * 60 * 60 * 24),
				endAt: null,
				isAllDay: false,
				isOnline: false,
				place: null,
				description: null,
				url: null,
				color: null,
				tags: [],
				imageId: null,
				capacity: null,
				isCancelled: false,
				isListed: true,
				createdById: remoteActor.id,
				status: 'approved',
				approvedById: null,
				channelId: null,
				createdAt: now,
				updatedAt: now,
			});
			await eventParticipationsRepository.insertOne({
				id: idService.gen(),
				eventId: remoteEvent.id,
				userId: localUser.id,
				status: 'going',
				reminder: 'hour',
				nextReminderAt: null,
			});

			const otherHostActor = await createUser({
				username: 'mallory',
				usernameLower: 'mallory',
				host: 'other.example',
				uri: 'https://other.example/users/mallory',
			}) as MiRemoteUser;
			const join = {
				type: 'Join',
				id: `${config.url}/event-participations/${idService.gen()}`,
				actor: `${config.url}/users/${localUser.id}`,
				object: remoteEvent.uri,
			} as unknown as IJoin;

			const result = await service.rejectJoin(otherHostActor, join);
			expect(result.startsWith('skip')).toBe(true);
			expect(await eventParticipationsRepository.findOneBy({ eventId: remoteEvent.id, userId: localUser.id })).not.toBeNull();
		});
	});
});
