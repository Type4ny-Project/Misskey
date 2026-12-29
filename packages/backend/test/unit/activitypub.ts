/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { describe, beforeAll, beforeEach, test, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';

import { MockResolver } from '../misc/mock-resolver.js';
import { StatusError } from '@/misc/status-error.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import type { IActor, IApDocument, ICollection, IObject, IPost } from '@/core/activitypub/type.js';
import type { MiRemoteUser, MiUser } from '@/models/User.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import { ApImageService } from '@/core/activitypub/models/ApImageService.js';
import { ApNoteService } from '@/core/activitypub/models/ApNoteService.js';
import { ApResolverService } from '@/core/activitypub/ApResolverService.js';
import { FanoutTimelineService } from '@/core/FanoutTimelineService.js';
import { AntennaService } from '@/core/AntennaService.js';
import { SearchService } from '@/core/SearchService.js';
import InstanceChart from '@/core/chart/charts/instance.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import { JsonLdService } from '@/core/activitypub/JsonLdService.js';
import { CONTEXT } from '@/core/activitypub/misc/contexts.js';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { MiMeta, MiNote, UserProfilesRepository, type InstancesRepository, type UserNotePiningsRepository } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { secureRndstr } from '@/misc/secure-rndstr.js';
import { DownloadService } from '@/core/DownloadService.js';
import { genAidx } from '@/misc/id/aidx.js';

const _filename = fileURLToPath(import.meta.url);
const _dirname = dirname(_filename);

const host = 'https://host1.test';

type NonTransientIActor = IActor & { id: string };
type NonTransientIPost = IPost & { id: string };

function createRandomActor({ actorHost = host } = {}): NonTransientIActor {
	const preferredUsername = secureRndstr(8);
	const actorId = `${actorHost}/users/${preferredUsername.toLowerCase()}`;

	return {
		'@context': 'https://www.w3.org/ns/activitystreams',
		id: actorId,
		type: 'Person',
		preferredUsername,
		inbox: `${actorId}/inbox`,
		outbox: `${actorId}/outbox`,
	};
}

function createRandomNote(actor: NonTransientIActor): NonTransientIPost {
	const id = secureRndstr(8);
	const noteId = `${new URL(actor.id).origin}/notes/${id}`;

	return {
		id: noteId,
		type: 'Note',
		attributedTo: actor.id,
		content: 'test test foo',
	};
}

function createRandomNotes(actor: NonTransientIActor, length: number): NonTransientIPost[] {
	return new Array(length).fill(null).map(() => createRandomNote(actor));
}

function createRandomFeaturedCollection(actor: NonTransientIActor, length: number): ICollection {
	const items = createRandomNotes(actor, length);

	return {
		'@context': 'https://www.w3.org/ns/activitystreams',
		type: 'Collection',
		id: actor.outbox as string,
		totalItems: items.length,
		items,
	};
}

async function createRandomRemoteUser(
	resolver: MockResolver,
	personService: ApPersonService,
): Promise<MiRemoteUser> {
	const actor = createRandomActor();
	resolver.register(actor.id, actor);

	return await personService.createPerson(actor.id, resolver);
}

describe('ActivityPub', () => {
	let userProfilesRepository: UserProfilesRepository;
	let userNotePiningsRepository: UserNotePiningsRepository;
	let imageService: ApImageService;
	let noteService: ApNoteService;
	let resolverService: ApResolverService;
	let fanoutService: FanoutTimelineService;
	let antennaService: AntennaService;
	let searchService: SearchService;
	let instancesRepository: InstancesRepository;
	let instanceChart: InstanceChart;
	let personService: ApPersonService;
	let rendererService: ApRendererService;
	let jsonLdService: JsonLdService;
	let usersRepository: Repository<MiUser>;
	let resolver: MockResolver;
	let redis: Redis;

	const metaInitial = {
		cacheRemoteFiles: true,
		cacheRemoteSensitiveFiles: true,
		enableFanoutTimeline: true,
		enableFanoutTimelineDbFallback: true,
		perUserHomeTimelineCacheMax: 100,
		perLocalUserUserTimelineCacheMax: 100,
		perRemoteUserUserTimelineCacheMax: 100,
		blockedHosts: [] as string[],
		sensitiveWords: [] as string[],
		prohibitedWords: [] as string[],
	} as MiMeta;
	const meta = { ...metaInitial };

	function updateMeta(newMeta: Partial<MiMeta>): void {
		for (const key in meta) {
			delete (meta as any)[key];
		}
		Object.assign(meta, newMeta);
	}

	beforeAll(async () => {
		const app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
		})
			.overrideProvider(DownloadService).useValue({
				async downloadUrl(url: string, path: string): Promise<{ filename: string }> {
					if (url.endsWith('.png')) {
						fs.copyFileSync(
							_dirname + '/../resources/hw.png',
							path,
						);
					}
					return {
						filename: 'dummy.tmp',
					};
				},
			})
			.overrideProvider(DI.meta).useFactory({ factory: () => meta })
			.compile();

		await app.init();
		app.enableShutdownHooks();

		userProfilesRepository = app.get(DI.userProfilesRepository);
		redis = app.get(DI.redis);
		userNotePiningsRepository = app.get(DI.userNotePiningsRepository);

		noteService = app.get<ApNoteService>(ApNoteService);
		resolverService = app.get(ApResolverService);
		fanoutService = app.get(FanoutTimelineService);
		antennaService = app.get(AntennaService);
		searchService = app.get(SearchService);
		instancesRepository = app.get(DI.instancesRepository);
		instanceChart = app.get(InstanceChart);
		personService = app.get<ApPersonService>(ApPersonService);
		rendererService = app.get<ApRendererService>(ApRendererService);
		imageService = app.get<ApImageService>(ApImageService);
		jsonLdService = app.get<JsonLdService>(JsonLdService);
		usersRepository = app.get(DI.usersRepository);
		resolver = new MockResolver(await app.resolve<LoggerService>(LoggerService));

		// Prevent ApPersonService from fetching instance, as it causes Jest import-after-test error
		const federatedInstanceService = app.get<FederatedInstanceService>(FederatedInstanceService);
		vi.spyOn(federatedInstanceService, 'fetch').mockImplementation(() => new Promise(() => { }));
	});

	beforeEach(() => {
		resolver.clear();
		resolver.skipFeatured = false;
	});

	describe('Parse minimum object', () => {
		const actor = createRandomActor();

		const post = {
			'@context': 'https://www.w3.org/ns/activitystreams',
			id: `${host}/users/${secureRndstr(8)}`,
			type: 'Note',
			attributedTo: actor.id,
			to: 'https://www.w3.org/ns/activitystreams#Public',
			content: 'あ',
		};

		test('Minimum Actor', async () => {
			resolver.register(actor.id, actor);

			const user = await personService.createPerson(actor.id, resolver);

			assert.deepStrictEqual(user.uri, actor.id);
			assert.deepStrictEqual(user.username, actor.preferredUsername);
			assert.deepStrictEqual(user.inbox, actor.inbox);
		});

		test('Minimum Note', async () => {
			resolver.register(actor.id, actor);
			resolver.register(post.id, post);

			const note = await noteService.createNote(post.id, undefined, resolver, true);

			assert.deepStrictEqual(note?.uri, post.id);
			assert.deepStrictEqual(note.visibility, 'public');
			assert.deepStrictEqual(note.text, post.content);
		});
	});

	describe('Outbox backfill', () => {
		const publicPost = (actor: NonTransientIActor): NonTransientIPost => ({
			...createRandomNote(actor),
			published: new Date(Date.now() - 86400000).toISOString(),
			to: 'as:Public',
		});

		async function backfill(actor: NonTransientIActor, posts: IPost[]) {
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);
			resolver.register(actor.outbox as string, {
				type: 'OrderedCollection',
				orderedItems: posts.map(object => ({ type: 'Create', actor: actor.id, object })),
			});
			const factory = vi.spyOn(resolverService, 'createResolver').mockResolvedValue(resolver);
			try {
				await noteService.backfillOutbox(user);
				await new Promise<void>(resolve => setImmediate(resolve));
			} finally {
				factory.mockRestore();
			}
		}

		test('records the result and retries users without notes after five minutes', async () => {
			const actor = createRandomActor();
			const busy = createRandomActor();
			for (const target of [actor, busy]) {
				resolver.register(target.id, target);
				resolver.register(target.outbox as string, { type: 'OrderedCollection', orderedItems: [] });
			}
			const user = await personService.createPerson(actor.id, resolver);
			const busyUser = await personService.createPerson(busy.id, resolver);

			const factory = vi.spyOn(resolverService, 'createResolver').mockResolvedValue(resolver);
			try {
				assert.strictEqual(await noteService.getOutboxBackfillStatus(user), null);
				await noteService.backfillOutbox(user);
				await noteService.backfillOutbox({ ...busyUser, notesCount: 1 });
				assert.strictEqual(await noteService.getOutboxBackfillStatus(user), 'done');
				const ttl = await redis.ttl(`outboxBackfill:${user.id}`);
				assert.ok(ttl > 0 && ttl <= 60 * 5);
				assert.ok(await redis.ttl(`outboxBackfill:${busyUser.id}`) > 60 * 5);
			} finally {
				factory.mockRestore();
			}
		});

		test('records running before the fetch starts, then failed when the outbox is unavailable', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);

			let release = () => {};
			const factory = vi.spyOn(resolverService, 'createResolver')
				.mockReturnValue(new Promise(resolve => release = () => resolve(resolver)));
			try {
				await noteService.startOutboxBackfill(user);
				assert.strictEqual(await noteService.getOutboxBackfillStatus(user), 'running');
				release();
				await vi.waitFor(async () => {
					assert.strictEqual(await noteService.getOutboxBackfillStatus(user), 'failed');
				});
			} finally {
				factory.mockRestore();
			}
		});

		test('claims once and never starts without recording running', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);
			const factory = vi.spyOn(resolverService, 'createResolver').mockReturnValue(new Promise(() => {}));
			try {
				await Promise.all([1, 2, 3].map(async () => {
					await noteService.startOutboxBackfill(user);
					assert.strictEqual(await noteService.getOutboxBackfillStatus(user), 'running');
				}));
				assert.strictEqual(factory.mock.calls.length, 1);
			} finally {
				factory.mockRestore();
			}
		});

		test('does not let an older run overwrite the status of a newer run', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			resolver.register(actor.outbox as string, { type: 'OrderedCollection', orderedItems: [] });
			const user = await personService.createPerson(actor.id, resolver);

			const releases: (() => void)[] = [];
			const factory = vi.spyOn(resolverService, 'createResolver')
				.mockImplementation(() => new Promise(resolve => releases.push(() => resolve(resolver))));
			try {
				const older = noteService.backfillOutbox(user);
				await vi.waitFor(() => assert.strictEqual(releases.length, 1));
				await redis.del(`outboxBackfill:${user.id}`);
				const newer = noteService.backfillOutbox(user);
				await vi.waitFor(() => assert.strictEqual(releases.length, 2));

				releases[0]();
				await older;
				assert.strictEqual(await noteService.getOutboxBackfillStatus(user), 'running');
				releases[1]();
				await newer;
				assert.strictEqual(await noteService.getOutboxBackfillStatus(user), 'done');
			} finally {
				factory.mockRestore();
			}
		});

		test('hides the previous status once the user is no longer a target', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);
			const factory = vi.spyOn(resolverService, 'createResolver').mockResolvedValue(resolver);
			const previous = { ...meta };
			try {
				await noteService.backfillOutbox(user);
				assert.strictEqual(await noteService.getOutboxBackfillStatus(user), 'failed');
				assert.strictEqual(await noteService.getOutboxBackfillStatus({ ...user, movedToUri: 'https://other.test/users/a' }), null);
				updateMeta({ ...meta, blockedHosts: [new URL(actor.id).hostname] });
				assert.strictEqual(await noteService.getOutboxBackfillStatus(user), null);
			} finally {
				updateMeta(previous);
				factory.mockRestore();
			}
		});

		test.each([
			['failed', new StatusError('unavailable', 503)],
			['failed', new Error('socket hang up')],
			['done', new StatusError('gone', 410)],
			['done', new IdentifiableError('09d79f9e-64f1-4316-9cfa-e75c4d091574', 'Instance is blocked')],
		])('reports %s when an outbox post fails with %s, keeping imported posts', async (expected, error) => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);
			const plain = publicPost(actor);
			const broken = publicPost(actor);
			resolver.register(actor.outbox as string, {
				type: 'OrderedCollection',
				orderedItems: [broken.id, plain].map(object => ({ type: 'Create', actor: actor.id, object })),
			});
			const original = resolver.resolve;
			const resolve = vi.spyOn(resolver, 'resolve').mockImplementation(async value => {
				if (value === broken.id) throw error;
				return await original.call(resolver, value);
			});
			const factory = vi.spyOn(resolverService, 'createResolver').mockResolvedValue(resolver);
			try {
				await noteService.backfillOutbox(user);
				assert.strictEqual(await noteService.getOutboxBackfillStatus(user), expected);
				assert.ok(await noteService.fetchNote(plain.id));
			} finally {
				resolve.mockRestore();
				factory.mockRestore();
			}
		});

		test('does not block the caller while Redis is slow', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);
			const slow = vi.spyOn(redis, 'eval').mockReturnValue(new Promise(() => {}));
			try {
				const startedAt = Date.now();
				await noteService.startOutboxBackfill(user);
				assert.ok(Date.now() - startedAt < 3000);
			} finally {
				slow.mockRestore();
			}
		});

		test('indexes and counts a backfilled note once without recording new instance activity', async () => {
			const actor = createRandomActor({ actorHost: `https://${secureRndstr(8).toLowerCase()}.test` });
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);
			const post = publicPost(actor);
			const create = { type: 'Create', actor: actor.id, object: post };
			resolver.register(actor.outbox as string, { type: 'OrderedCollection', orderedItems: [create, create] });

			const factory = vi.spyOn(resolverService, 'createResolver').mockResolvedValue(resolver);
			const index = vi.spyOn(searchService, 'indexNote');
			const chart = vi.spyOn(instanceChart, 'updateNote');
			const previous = { ...meta };
			try {
				updateMeta({ ...meta, enableStatsForFederatedInstances: true, enableChartsForFederatedInstances: true });
				await noteService.backfillOutbox(user);
				await vi.waitFor(async () => {
					const instance = await instancesRepository.findOneBy({ host: user.host });
					assert.strictEqual(instance?.notesCount, 1);
				});
				assert.strictEqual(index.mock.calls.filter(([note]) => note.uri === post.id).length, 1);
				assert.ok(!chart.mock.calls.some(([host]) => host === user.host));
			} finally {
				updateMeta(previous);
				factory.mockRestore();
				index.mockRestore();
				chart.mockRestore();
			}
		});

		test('imports a public thread across origins silently and reuses its target for quotes', async () => {
			const actor = createRandomActor();
			const other = createRandomActor({ actorHost: 'https://host2.test' });
			other.featured = `${other.id}/featured`;
			resolver.register(other.id, other);
			const root = publicPost(other);
			const parent = { ...publicPost(other), inReplyTo: root.id };
			const reply = { ...publicPost(actor), inReplyTo: { ...parent, content: 'untrusted embedded content' } };
			const quote = { ...publicPost(actor), _misskey_quote: parent.id, quoteUrl: parent.id };
			resolver.register(root.id, root);
			resolver.register(parent.id, parent);
			const push = vi.spyOn(fanoutService, 'push');
			const antennas = vi.spyOn(antennaService, 'addNoteToAntennas');
			try {
				await backfill(actor, [reply, quote]);
				const notes = await Promise.all([root, parent, reply, quote].map(post => noteService.fetchNote(post.id)));
				for (const note of notes) {
					assert.ok(note);
					assert.deepStrictEqual(push.mock.calls.filter(call => call[1] === note.id).map(call => call[0]), [`userTimeline:${note.userId}`]);
					assert.ok(!antennas.mock.calls.some(call => call[0].id === note.id));
				}
				assert.strictEqual(notes[1]!.text, parent.content);
				assert.strictEqual(notes[1]!.replyId, notes[0]!.id);
				assert.strictEqual(notes[2]!.replyId, notes[1]!.id);
				assert.strictEqual(notes[3]!.renoteId, notes[1]!.id);
				assert.notStrictEqual(notes[2]!.userId, notes[1]!.userId);
				assert.strictEqual(resolver.remoteGetTrials().filter(uri => uri === parent.id).length, 1);
				assert.ok(!resolver.remoteGetTrials().includes(other.featured));
			} finally {
				push.mockRestore();
				antennas.mockRestore();
			}
		});

		test('skips private targets, cycles and chains beyond two hops without creating detached posts', async () => {
			const actor = createRandomActor();
			const hidden = { ...publicPost(actor), to: `${actor.id}/followers`, cc: 'as:Public' };
			const quote = { ...publicPost(actor), quoteUrl: hidden.id };
			const cycle = publicPost(actor);
			const parent = { ...publicPost(actor), inReplyTo: cycle.id };
			cycle.inReplyTo = parent.id;
			const third = publicPost(actor);
			const second = { ...publicPost(actor), inReplyTo: third.id };
			const first = { ...publicPost(actor), quoteUrl: second.id };
			const reply = { ...publicPost(actor), inReplyTo: first.id };
			for (const post of [hidden, parent, first, second, third]) resolver.register(post.id, post);
			const plain = publicPost(actor);
			await backfill(actor, [quote, cycle, reply, plain]);
			for (const post of [hidden, quote, cycle, parent, first, second, third, reply]) {
				assert.strictEqual(await noteService.fetchNote(post.id), null);
			}
			assert.ok(!resolver.remoteGetTrials().includes(third.id));
			assert.ok(!resolver.remoteGetTrials().includes(cycle.id));
			assert.ok(await noteService.fetchNote(plain.id));
		});

		test('shares ten reference attempts across replies and quotes, including failed fetches', async () => {
			const actor = createRandomActor();
			const targets = Array.from({ length: 11 }, () => publicPost(actor));
			const posts = targets.map((target, index) => ({
				...publicPost(actor),
				...(index % 2 ? { inReplyTo: target.id } : { quoteUrl: target.id }),
			}));
			const plain = publicPost(actor);
			await backfill(actor, [...posts, plain]);
			const trials = resolver.remoteGetTrials().filter(uri => targets.some(target => target.id === uri));
			assert.deepStrictEqual(trials, targets.slice(0, 10).map(target => target.id));
			assert.ok(await noteService.fetchNote(plain.id));
		});

		test('imports only public posts by the actor from the first page, without new-note fanout', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);
			const first = `${actor.outbox}?page=true`;
			resolver.register(actor.outbox as string, { type: 'OrderedCollection', first });

			const post = { ...createRandomNote(actor), published: new Date(Date.now() - 86400000).toISOString(), to: 'as:Public' };
			const hidden = { ...post, id: `${post.id}/hidden`, to: `${actor.id}/followers`, cc: 'as:Public' };
			const other = { ...post, id: `${post.id}/other`, attributedTo: `${actor.id}2` };
			const extra = { ...post, id: `${post.id}/extra` };
			const create = (object: IObject) => ({ type: 'Create', actor: actor.id, object });
			resolver.register(first, {
				type: 'OrderedCollectionPage',
				orderedItems: [
					'https://other.test/activity', create(hidden), create(other), create(post), create(post),
					...Array(15).fill({ type: 'Announce' }), create(extra),
				],
				next: `${first}&next=1`,
			});

			const factory = vi.spyOn(resolverService, 'createResolver').mockResolvedValue(resolver);
			const push = vi.spyOn(fanoutService, 'push');
			const antennas = vi.spyOn(antennaService, 'addNoteToAntennas');
			try {
				await Promise.all([noteService.backfillOutbox(user), noteService.backfillOutbox(user)]);
				await new Promise<void>(resolve => setImmediate(resolve));
				const note = await noteService.fetchNote(post.id);
				assert.strictEqual(note?.userId, user.id);
				assert.strictEqual(note.visibility, 'public');
				assert.strictEqual(await noteService.fetchNote(hidden.id), null);
				assert.strictEqual(await noteService.fetchNote(other.id), null);
				assert.strictEqual(await noteService.fetchNote(extra.id), null);
				assert.deepStrictEqual(resolver.remoteGetTrials().slice(1), [actor.id, actor.outbox, first]);
				assert.deepStrictEqual(push.mock.calls.filter(call => call[1] === note.id).map(call => call[0]), [`userTimeline:${user.id}`]);
				assert.ok(!antennas.mock.calls.some(call => call[0].id === note.id));
			} finally {
				factory.mockRestore();
				push.mockRestore();
				antennas.mockRestore();
			}
		});

		test('resolves linked posts once and ignores a foreign first page', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);
			const post = { ...createRandomNote(actor), published: new Date().toISOString(), to: 'Public' };
			const create = { type: 'Create', actor: actor.id, object: post.id };
			resolver.register(post.id, post);
			resolver.register(actor.outbox as string, { type: 'OrderedCollection', orderedItems: [create, create] });
			const other = await createRandomRemoteUser(resolver, personService);
			resolver.register(`${other.uri}/outbox`, { type: 'OrderedCollection', first: 'https://other.test/page' });

			const factory = vi.spyOn(resolverService, 'createResolver').mockResolvedValue(resolver);
			try {
				await noteService.backfillOutbox(user);
				await noteService.backfillOutbox(other);
				assert.strictEqual((await noteService.fetchNote(post.id))?.userId, user.id);
				assert.strictEqual(resolver.remoteGetTrials().filter(uri => uri === post.id).length, 1);
				assert.ok(!resolver.remoteGetTrials().includes('https://other.test/page'));
			} finally {
				factory.mockRestore();
			}
		});
	});

	describe('Name field', () => {
		test('Truncate long name', async () => {
			const actor = {
				...createRandomActor(),
				name: secureRndstr(129),
			};

			resolver.register(actor.id, actor);

			const user = await personService.createPerson(actor.id, resolver);

			assert.deepStrictEqual(user.name, actor.name.slice(0, 128));
		});

		test('Normalize empty name', async () => {
			const actor = {
				...createRandomActor(),
				name: '',
			};

			resolver.register(actor.id, actor);

			const user = await personService.createPerson(actor.id, resolver);

			assert.strictEqual(user.name, null);
		});
	});

	describe('Remote actor updates', () => {
		test('explicit null discoverable does not opt a new actor into discovery; omission keeps the default', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, { ...actor, discoverable: null });
			const user = await personService.createPerson(actor.id, resolver);
			assert.strictEqual((await usersRepository.findOneByOrFail({ id: user.id })).isExplorable, false);
			const other = await createRandomRemoteUser(resolver, personService);
			assert.strictEqual((await usersRepository.findOneByOrFail({ id: other.id })).isExplorable, true);
		});

		test.each([true, false])('keeps discoverable=%s on null or omission and accepts an explicit change', async discoverable => {
			const actor = createRandomActor();
			resolver.register(actor.id, { ...actor, discoverable });
			const user = await personService.createPerson(actor.id, resolver);
			const check = async (expected: boolean) => {
				assert.strictEqual((await usersRepository.findOneByOrFail({ id: user.id })).isExplorable, expected);
				assert.strictEqual((await personService.fetchPerson(actor.id))?.isExplorable, expected);
			};
			await check(discoverable);
			for (const value of [null, undefined, !discoverable]) {
				resolver.register(actor.id, { ...actor, discoverable: value });
				await personService.updatePerson(actor.id, resolver);
				await check(value ?? discoverable);
			}
		});

		test.each(['deleted', 'removed'])('does not fetch media for a %s actor left in the URI cache', async state => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);
			if (state === 'removed') {
				await usersRepository.delete({ id: user.id });
			} else {
				await usersRepository.update({ id: user.id }, { isDeleted: true });
			}
			assert.strictEqual((await personService.fetchPerson(actor.id))?.isDeleted, false);
			const icon = { type: 'Image', url: `${host}/actor.png` };
			resolver.register(actor.id, { ...actor, icon, image: icon });
			const resolve = vi.spyOn(imageService, 'resolveImage').mockResolvedValue(null);
			try {
				await personService.updatePerson(actor.id, resolver);
				assert.strictEqual(resolve.mock.calls.length, 0);
			} finally {
				resolve.mockRestore();
			}
		});
	});

	describe('alsoKnownAs field', () => {
		test('Handle alsoKnownAs as an array', async () => {
			const actor = {
				...createRandomActor(),
				alsoKnownAs: ['https://example.com/users/alice', 'https://example.com/users/alice2'],
			};

			resolver.register(actor.id, actor);

			const user = await personService.createPerson(actor.id, resolver);

			assert.deepStrictEqual(user.alsoKnownAs, actor.alsoKnownAs);
		});

		test('Handle alsoKnownAs as a string', async () => {
			const actor = {
				...createRandomActor(),
				alsoKnownAs: 'https://example.com/users/alice',
			};

			resolver.register(actor.id, actor);

			const user = await personService.createPerson(actor.id, resolver);

			assert.deepStrictEqual(user.alsoKnownAs, [actor.alsoKnownAs]);
		});

		test('Update person with alsoKnownAs as a string', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);
			const user = await personService.createPerson(actor.id, resolver);

			const updatedActor = {
				...actor,
				alsoKnownAs: 'https://example.com/users/alice',
			};
			resolver.register(actor.id, updatedActor);

			await personService.updatePerson(actor.id, resolver, updatedActor);

			const updatedUser = await personService.fetchPerson(actor.id);
			assert.deepStrictEqual(updatedUser?.alsoKnownAs, [updatedActor.alsoKnownAs]);
		});
	});

	describe('_misskey_followRequestsOnlyFromFollowing field', () => {
		test('Defaults to false', async () => {
			const actor = createRandomActor();
			resolver.register(actor.id, actor);

			const user = await personService.createPerson(actor.id, resolver);

			assert.strictEqual(user.followRequestsOnlyFromFollowing, false);
		});

		test('Saved on create and update', async () => {
			const actor = {
				...createRandomActor(),
				manuallyApprovesFollowers: true,
				_misskey_followRequestsOnlyFromFollowing: true,
			};
			resolver.register(actor.id, actor);

			const user = await personService.createPerson(actor.id, resolver);
			assert.strictEqual(user.followRequestsOnlyFromFollowing, true);

			const updatedActor = {
				...actor,
				_misskey_followRequestsOnlyFromFollowing: false,
			};
			resolver.register(actor.id, updatedActor);

			await personService.updatePerson(actor.id, resolver, updatedActor);

			const updatedUser = await personService.fetchPerson(actor.id);
			assert.strictEqual(updatedUser?.followRequestsOnlyFromFollowing, false);
		});
	});

	describe('Collection visibility', () => {
		test('Public following/followers', async () => {
			const actor = createRandomActor();
			actor.following = {
				id: `${actor.id}/following`,
				type: 'OrderedCollection',
				totalItems: 0,
				first: `${actor.id}/following?page=1`,
			};
			actor.followers = `${actor.id}/followers`;

			resolver.register(actor.id, actor);
			resolver.register(actor.followers, {
				id: actor.followers,
				type: 'OrderedCollection',
				totalItems: 0,
				first: `${actor.followers}?page=1`,
			});

			const user = await personService.createPerson(actor.id, resolver);
			const userProfile = await userProfilesRepository.findOneByOrFail({ userId: user.id });

			assert.deepStrictEqual(userProfile.followingVisibility, 'public');
			assert.deepStrictEqual(userProfile.followersVisibility, 'public');
		});

		test('Private following/followers', async () => {
			const actor = createRandomActor();
			actor.following = {
				id: `${actor.id}/following`,
				type: 'OrderedCollection',
				totalItems: 0,
				// first: …
			};
			actor.followers = `${actor.id}/followers`;

			resolver.register(actor.id, actor);
			//resolver.register(actor.followers, { … });

			const user = await personService.createPerson(actor.id, resolver);
			const userProfile = await userProfilesRepository.findOneByOrFail({ userId: user.id });

			assert.deepStrictEqual(userProfile.followingVisibility, 'private');
			assert.deepStrictEqual(userProfile.followersVisibility, 'private');
		});
	});

	describe('Renderer', () => {
		test('Render an announce with visibility: followers', () => {
			rendererService.renderAnnounce('https://example.com/notes/00example', {
				id: genAidx(Date.now()),
				visibility: 'followers',
			} as MiNote);
		});
	});

	describe('Featured', () => {
		async function pinnedIds(userId: string): Promise<string[]> {
			const pins = await userNotePiningsRepository.find({ where: { userId }, order: { id: 'DESC' } });
			return pins.map(pin => pin.noteId);
		}

		test('keeps the first occurrence of each resolved note in the first five slots and clears empty collections', async () => {
			const actor = createRandomActor();
			actor.featured = `${actor.id}/collections/featured`;
			const featured = createRandomFeaturedCollection(actor, 4);
			const items = featured.items as NonTransientIPost[];
			resolver.register(actor.id, actor);
			resolver.register(actor.featured, featured);
			const user = await personService.createPerson(actor.id, resolver);
			const [a, b, c, d] = await pinnedIds(user.id);
			assert.ok(a && b && c && d);

			resolver.register(actor.featured, {
				...featured,
				items: [items[2], items[0], items[2], items[1], items[0], items[3]],
				totalItems: 6,
			});
			await personService.updateFeatured(user.id, resolver);
			assert.deepStrictEqual(await pinnedIds(user.id), [c, a, b]);

			resolver.register(actor.featured, createRandomFeaturedCollection(actor, 0));
			await personService.updateFeatured(user.id, resolver);
			assert.deepStrictEqual(await pinnedIds(user.id), []);
		});

		test('rejects a failed insert and rolls back the previous pins', async () => {
			const actor = createRandomActor();
			actor.featured = `${actor.id}/collections/featured`;
			resolver.register(actor.id, actor);
			resolver.register(actor.featured, createRandomFeaturedCollection(actor, 2));
			const user = await personService.createPerson(actor.id, resolver);
			const before = await pinnedIds(user.id);
			assert.strictEqual(before.length, 2);
			// 解決したノートが固定の保存前に削除された場合と同じ外部キーエラーを起こす。
			const resolve = vi.spyOn(noteService, 'resolveNote').mockResolvedValueOnce({ id: genAidx(Date.now()) } as MiNote);
			try {
				await assert.rejects(personService.updateFeatured(user.id, resolver), { code: '23503' });
				assert.deepStrictEqual(await pinnedIds(user.id), before);
			} finally {
				resolve.mockRestore();
			}
		});

		test('concurrent refreshes of the same remote actor leave a single ordered set', async () => {
			const actor = createRandomActor();
			actor.featured = `${actor.id}/collections/featured`;
			resolver.register(actor.id, actor);
			resolver.register(actor.featured, createRandomFeaturedCollection(actor, 3));
			const user = await personService.createPerson(actor.id, resolver);
			const before = await pinnedIds(user.id);
			assert.strictEqual(before.length, 3);
			await Promise.all(Array.from({ length: 4 }, () => personService.updateFeatured(user.id, resolver)));
			assert.deepStrictEqual(await pinnedIds(user.id), before);
		});

		test('Fetch featured notes from IActor', async () => {
			const actor = createRandomActor();
			actor.featured = `${actor.id}/collections/featured`;

			const featured = createRandomFeaturedCollection(actor, 5);

			resolver.register(actor.id, actor);
			resolver.register(actor.featured, featured);

			await personService.createPerson(actor.id, resolver);

			// All notes in `featured` are same-origin, no need to fetch notes again
			assert.deepStrictEqual(resolver.remoteGetTrials(), [actor.id, actor.featured]);

			// Created notes without resolving anything
			for (const item of featured.items as IPost[]) {
				const note = await noteService.fetchNote(item);
				assert.ok(note);
				assert.strictEqual(note.text, 'test test foo');
				assert.strictEqual(note.uri, item.id);
			}
		});

		test('Ignore featured notes from IActor pointing to another remote server', async () => {
			const actor1 = createRandomActor();
			actor1.featured = `${actor1.id}/collections/featured`;
			const actor2 = createRandomActor({ actorHost: 'https://host2.test' });

			const actor2Note = createRandomNote(actor2);
			const featured = createRandomFeaturedCollection(actor1, 0);
			(featured.items as IPost[]).push({
				...actor2Note,
				content: 'test test bar', // fraud!
			});

			resolver.register(actor1.id, actor1);
			resolver.register(actor1.featured, featured);
			resolver.register(actor2.id, actor2);
			resolver.register(actor2Note.id, actor2Note);

			await personService.createPerson(actor1.id, resolver);

			// actor2Note is from a different server and must not be fetched
			assert.deepStrictEqual(
				resolver.remoteGetTrials(),
				[actor1.id, actor1.featured],
			);

			const note = await noteService.fetchNote(actor2Note.id);
			assert.strictEqual(note, null);
		});

		test('Ignore featured collection on another remote server', async () => {
			const actor = createRandomActor();
			actor.featured = 'https://host2.test/collections/featured';

			const featured = createRandomFeaturedCollection(actor, 5);

			resolver.register(actor.id, actor);
			resolver.register(actor.featured, featured);

			await personService.createPerson(actor.id, resolver);

			assert.deepStrictEqual(resolver.remoteGetTrials(), [actor.id]);
		});

		test('Limit the number of featured items to resolve', async () => {
			const actor = createRandomActor();
			actor.featured = `${actor.id}/collections/featured`;

			const notes = createRandomNotes(actor, 300);
			const featured: ICollection = {
				'@context': 'https://www.w3.org/ns/activitystreams',
				type: 'Collection',
				id: actor.featured,
				totalItems: notes.length,
				items: notes.map(note => note.id),
			};

			resolver.register(actor.id, actor);
			resolver.register(actor.featured, featured);
			for (const note of notes) {
				resolver.register(note.id, note);
			}

			await personService.createPerson(actor.id, resolver);

			// Only the first 5 notes are fetched
			assert.deepStrictEqual(
				resolver.remoteGetTrials(),
				[actor.id, actor.featured, ...notes.slice(0, 5).map(note => note.id)],
			);
		});

		test('Fetch a note that is a featured note of the attributed actor', async () => {
			const actor = createRandomActor();
			actor.featured = `${actor.id}/collections/featured`;

			const featured = createRandomFeaturedCollection(actor, 5);
			const firstNote = (featured.items as NonTransientIPost[])[0];

			resolver.register(actor.id, actor);
			resolver.register(actor.featured, featured);
			resolver.register(firstNote.id, firstNote);

			const note = await noteService.createNote(firstNote.id as string, undefined, resolver);
			assert.strictEqual(note?.uri, firstNote.id);
		});
	});

	describe('Quote', () => {
		test('Resolve the quoted note with the same resolver', async () => {
			const actor = createRandomActor();
			const quoted = createRandomNote(actor);
			const note: NonTransientIPost = {
				...createRandomNote(actor),
				_misskey_quote: quoted.id,
			};

			resolver.register(actor.id, actor);
			resolver.register(quoted.id, quoted);
			resolver.register(note.id, note);

			const created = await noteService.createNote(note.id, undefined, resolver, true);
			assert.ok(created);
			assert.ok(created.renoteId);

			// The quoted note is fetched through the given resolver,
			// so that the recursion limit applies to the whole quote chain
			assert.ok(resolver.remoteGetTrials().includes(quoted.id));

			const quotedNote = await noteService.fetchNote(quoted.id);
			assert.strictEqual(created.renoteId, quotedNote?.id);
		});
	});

	describe('Images', () => {
		test('Render image document with dimensions', () => {
			const rendered = rendererService.renderDocument({
				id: genAidx(Date.now()),
				type: 'image/png',
				webpublicType: null,
				url: 'https://example.test/files/image.png',
				webpublicUrl: null,
				comment: null,
				isSensitive: false,
				properties: { width: 3600, height: 1890 },
				uri: null,
				userHost: null,
				isLink: false,
				webpublicAccessKey: null,
			} as MiDriveFile);

			assert.strictEqual(rendered.type, 'Document');
			assert.strictEqual(rendered.mediaType, 'image/png');
			assert.strictEqual(rendered.width, 3600);
			assert.strictEqual(rendered.height, 1890);
		});

		test('Create images', async () => {
			const imageObject: IApDocument = {
				type: 'Document',
				mediaType: 'image/png',
				url: 'http://host1.test/foo.png',
				name: '',
			};
			const driveFile = await imageService.createImage(
				await createRandomRemoteUser(resolver, personService),
				imageObject,
			);
			assert.ok(driveFile && !driveFile.isLink);

			const sensitiveImageObject: IApDocument = {
				type: 'Document',
				mediaType: 'image/png',
				url: 'http://host1.test/bar.png',
				name: '',
				sensitive: true,
			};
			const sensitiveDriveFile = await imageService.createImage(
				await createRandomRemoteUser(resolver, personService),
				sensitiveImageObject,
			);
			assert.ok(sensitiveDriveFile && !sensitiveDriveFile.isLink);
		});

		test('cacheRemoteFiles=false disables caching', async () => {
			updateMeta({ ...metaInitial, cacheRemoteFiles: false });

			const imageObject: IApDocument = {
				type: 'Document',
				mediaType: 'image/png',
				url: 'http://host1.test/foo.png',
				name: '',
			};
			const driveFile = await imageService.createImage(
				await createRandomRemoteUser(resolver, personService),
				imageObject,
			);
			assert.ok(driveFile && driveFile.isLink);

			const sensitiveImageObject: IApDocument = {
				type: 'Document',
				mediaType: 'image/png',
				url: 'http://host1.test/bar.png',
				name: '',
				sensitive: true,
			};
			const sensitiveDriveFile = await imageService.createImage(
				await createRandomRemoteUser(resolver, personService),
				sensitiveImageObject,
			);
			assert.ok(sensitiveDriveFile && sensitiveDriveFile.isLink);
		});

		test('cacheRemoteSensitiveFiles=false only affects sensitive files', async () => {
			updateMeta({ ...metaInitial, cacheRemoteSensitiveFiles: false });

			const imageObject: IApDocument = {
				type: 'Document',
				mediaType: 'image/png',
				url: 'http://host1.test/foo.png',
				name: '',
			};
			const driveFile = await imageService.createImage(
				await createRandomRemoteUser(resolver, personService),
				imageObject,
			);
			assert.ok(driveFile && !driveFile.isLink);

			const sensitiveImageObject: IApDocument = {
				type: 'Document',
				mediaType: 'image/png',
				url: 'http://host1.test/bar.png',
				name: '',
				sensitive: true,
			};
			const sensitiveDriveFile = await imageService.createImage(
				await createRandomRemoteUser(resolver, personService),
				sensitiveImageObject,
			);
			assert.ok(sensitiveDriveFile && sensitiveDriveFile.isLink);
		});

		test.each([
			['🇯🇵'.repeat(257), '🇯🇵'.repeat(256)],
			['e\u0301'.repeat(257), 'e\u0301'.repeat(256)],
			['a'.repeat(511) + '🦊b', 'a'.repeat(511) + '🦊'],
			['🦊'.repeat(512), '🦊'.repeat(512)],
		])('stores remote alt text within the database code point limit (case %#)', async (name, expected) => {
			updateMeta({ ...metaInitial, cacheRemoteFiles: false });
			try {
				const owner = await createRandomRemoteUser(resolver, personService);
				const file = await imageService.createImage(owner, {
					type: 'Document',
					url: `${host}/alt.png`,
					name,
				});
				assert.ok(file?.isLink);
				assert.strictEqual(file.comment, expected);
			} finally {
				updateMeta(metaInitial);
			}
		});

		test('Link is not an attachment files', async () => {
			const linkObject: IObject = {
				type: 'Link',
				href: 'https://example.com/',
			};
			const driveFile = await imageService.createImage(
				await createRandomRemoteUser(resolver, personService),
				linkObject,
			);
			assert.strictEqual(driveFile, null);
		});
	});

	describe('JSON-LD', () => {
		test('Compaction', async () => {
			const jsonLd = jsonLdService.use();

			const object = {
				'@context': [
					'https://www.w3.org/ns/activitystreams',
					{
						_misskey_quote: 'https://misskey-hub.net/ns#_misskey_quote',
						unknown: 'https://example.org/ns#unknown',
						undefined: null,
					},
				],
				id: 'https://example.com/notes/42',
				type: 'Note',
				attributedTo: 'https://example.com/users/1',
				to: ['https://www.w3.org/ns/activitystreams#Public'],
				content: 'test test foo',
				_misskey_quote: 'https://example.com/notes/1',
				unknown: 'test test bar',
				undefined: 'test test baz',
			};
			const compacted = await jsonLd.compact(object);

			assert.deepStrictEqual(compacted, {
				'@context': CONTEXT,
				id: 'https://example.com/notes/42',
				type: 'Note',
				attributedTo: 'https://example.com/users/1',
				to: 'as:Public',
				content: 'test test foo',
				_misskey_quote: 'https://example.com/notes/1',
				'https://example.org/ns#unknown': 'test test bar',
				// undefined: 'test test baz',
			});
		});

		test('Compaction keeps _misskey_followRequestsOnlyFromFollowing', async () => {
			const jsonLd = jsonLdService.use();

			const object = {
				'@context': CONTEXT,
				id: 'https://example.com/users/1',
				type: 'Person',
				manuallyApprovesFollowers: true,
				_misskey_followRequestsOnlyFromFollowing: true,
			};
			const compacted = await jsonLd.compact(object);

			assert.strictEqual((compacted as Record<string, unknown>)._misskey_followRequestsOnlyFromFollowing, true);
		});
	});
});
