/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { loadConfig } from '@/config.js';
import { DI } from '@/di-symbols.js';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { IdService } from '@/core/IdService.js';
import { QueryService } from '@/core/QueryService.js';
import type { BlockingsRepository, EventsRepository, MiMeta, MutingsRepository, UserProfilesRepository, UsersRepository } from '@/models/_.js';
import type { MiUser } from '@/models/User.js';

describe('QueryService.generateBlockedHostQueryForNote', () => {
	const { db } = loadConfig();
	const source = new DataSource({
		type: 'postgres', host: db.host, port: db.port, username: db.user, password: db.pass, database: db.db,
	});

	beforeAll(async () => {
		await source.initialize();
	});

	afterAll(async () => {
		await source.destroy();
	});

	function query(blockedHosts: string[], excludeAuthor = false) {
		const service = new QueryService(mock(), mock(), mock(), mock(), mock(), mock(), mock(), mock<MiMeta>({ blockedHosts }), mock());
		// 全行を同じ SQL で評価する。テスト用 DB のテーブルには触れない。
		const rows = `(SELECT * FROM (VALUES
			(1, 1, NULL, NULL, NULL, NULL, NULL),
			(2, 1, 'BLOCKED.test', NULL, NULL, NULL, NULL),
			(3, 1, 'ok.test', 2, 'a.b.blocked.test', NULL, NULL),
			(4, 1, 'ok.test', NULL, NULL, 2, 'other.test'),
			(5, 1, 'notblocked.test', NULL, NULL, NULL, NULL),
			(6, 1, 'blocked.test', 1, 'blocked.test', 1, 'blocked.test'),
			(7, 1, 'blocked.test', 2, 'blocked.test', NULL, NULL)
		) AS sample(id, userId, userHost, replyUserId, replyUserHost, renoteUserId, renoteUserHost))`;
		const q = source.createQueryBuilder().select('note.id', 'id').from(rows, 'note').orderBy('note.id');
		service.generateBlockedHostQueryForNote(q, excludeAuthor);
		return q;
	}

	test('binds one array for all host columns and preserves domain and subdomain matching', async () => {
		const q = query(['blocked.test', 'other.test']);
		const [sql, parameters] = q.getQueryAndParameters();
		expect(parameters).toEqual([['blocked.test', '%.blocked.test', 'other.test', '%.other.test']]);
		expect(sql.match(/NOT ILIKE ALL\(\(SELECT /g)).toHaveLength(3);
		expect(await q.getRawMany()).toEqual([{ id: 1 }, { id: 5 }]);
	});

	test('exempting the author still excludes replies and renotes of other blocked users', async () => {
		const q = query(['blocked.test', 'other.test'], true);
		expect(await q.getRawMany()).toEqual([{ id: 1 }, { id: 2 }, { id: 5 }, { id: 6 }]);
	});

	test('an empty list needs no array or pattern matching', async () => {
		const q = query([]);
		expect(q.getSql()).not.toContain('ILIKE');
		expect(await q.getRawMany()).toHaveLength(7);
	});
});

describe('QueryService.generateEventFilteringQuery', () => {
	let app: TestingModule;
	let service: QueryService;
	let meta: MiMeta;
	let idService: IdService;
	let usersRepository: UsersRepository;
	let userProfilesRepository: UserProfilesRepository;
	let eventsRepository: EventsRepository;
	let mutingsRepository: MutingsRepository;
	let blockingsRepository: BlockingsRepository;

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

	async function createEvent(creator: MiUser, title: string) {
		const now = new Date();
		return await eventsRepository.insertOne({
			id: idService.gen(),
			uri: null,
			remoteGoingCount: null,
			title,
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
			createdById: creator.id,
			status: 'approved',
			approvedById: null,
			channelId: null,
			createdAt: now,
			updatedAt: now,
		});
	}

	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
		}).compile();

		await app.init();
		app.enableShutdownHooks();

		service = app.get(QueryService);
		meta = app.get(DI.meta);
		idService = app.get(IdService);
		usersRepository = app.get(DI.usersRepository);
		userProfilesRepository = app.get(DI.userProfilesRepository);
		eventsRepository = app.get(DI.eventsRepository);
		mutingsRepository = app.get(DI.mutingsRepository);
		blockingsRepository = app.get(DI.blockingsRepository);
	});

	beforeEach(() => {
		meta.blockedHosts = [];
		meta.eventBlockedHosts = [];
	});

	afterEach(async () => {
		await eventsRepository.createQueryBuilder().delete().execute();
		await mutingsRepository.createQueryBuilder().delete().execute();
		await blockingsRepository.createQueryBuilder().delete().execute();
		await userProfilesRepository.createQueryBuilder().delete().execute();
		await usersRepository.createQueryBuilder().delete().execute();
	});

	afterAll(async () => {
		await app.close();
	});

	test('excludes muted, blocked, suspended, muted-instance and event-blocked creators but keeps own and local events', async () => {
		meta.blockedHosts = ['blocked.example'];
		meta.eventBlockedHosts = ['event-blocked.example'];

		const me = await createUser({ username: 'me', usernameLower: 'me' });
		const normalLocal = await createUser({ username: 'normal', usernameLower: 'normal' });
		const muted = await createUser({ username: 'muted', usernameLower: 'muted' });
		const blockedByMe = await createUser({ username: 'blockedbyme', usernameLower: 'blockedbyme' });
		const blockingMe = await createUser({ username: 'blockingme', usernameLower: 'blockingme' });
		const mutedInstance = await createUser({
			username: 'mutedinstance', usernameLower: 'mutedinstance',
			host: 'muted-instance.example', uri: 'https://muted-instance.example/users/mutedinstance',
		});
		const blockedHost = await createUser({
			username: 'blockedhost', usernameLower: 'blockedhost',
			host: 'blocked.example', uri: 'https://blocked.example/users/blockedhost',
		});
		const eventBlockedHost = await createUser({
			username: 'eventblocked', usernameLower: 'eventblocked',
			host: 'event-blocked.example', uri: 'https://event-blocked.example/users/eventblocked',
		});
		const eventBlockedSubdomain = await createUser({
			username: 'eventsub', usernameLower: 'eventsub',
			host: 'sub.event-blocked.example', uri: 'https://sub.event-blocked.example/users/eventsub',
		});
		const suspended = await createUser({ username: 'suspended', usernameLower: 'suspended', isSuspended: true });

		await mutingsRepository.insert({ id: idService.gen(), muterId: me.id, muteeId: muted.id, expiresAt: null });
		await blockingsRepository.insert({ id: idService.gen(), blockerId: me.id, blockeeId: blockedByMe.id });
		await blockingsRepository.insert({ id: idService.gen(), blockerId: blockingMe.id, blockeeId: me.id });
		await userProfilesRepository.update({ userId: me.id }, { mutedInstances: ['muted-instance.example'] });

		const events = [
			await createEvent(me, 'own'),
			await createEvent(normalLocal, 'normal'),
			await createEvent(muted, 'muted'),
			await createEvent(blockedByMe, 'blockedByMe'),
			await createEvent(blockingMe, 'blockingMe'),
			await createEvent(mutedInstance, 'mutedInstance'),
			await createEvent(blockedHost, 'blockedHost'),
			await createEvent(eventBlockedHost, 'eventBlockedHost'),
			await createEvent(eventBlockedSubdomain, 'eventBlockedSubdomain'),
			await createEvent(suspended, 'suspended'),
		];

		const q = eventsRepository.createQueryBuilder('event');
		service.generateEventFilteringQuery(q, me);
		const result = await q.orderBy('event.id', 'ASC').getMany();

		expect(result.map(event => event.title).sort()).toEqual(['normal', 'own']);
		expect(result).toHaveLength(2);
		expect(events).toHaveLength(10);
	});
});
