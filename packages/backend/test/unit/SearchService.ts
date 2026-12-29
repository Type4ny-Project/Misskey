/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { SelectQueryBuilder } from 'typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import type { Index, Meilisearch } from 'meilisearch';
import { type Config, loadConfig } from '@/config.js';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { SearchService } from '@/core/SearchService.js';
import { QueryService } from '@/core/QueryService.js';
import SearchByTag from '@/server/api/endpoints/notes/search-by-tag.js';
import type { MiLocalUser } from '@/models/User.js';
import { CacheService } from '@/core/CacheService.js';
import { IdService } from '@/core/IdService.js';
import { DI } from '@/di-symbols.js';
import {
	type BlockingsRepository,
	type ChannelsRepository,
	type FollowingsRepository,
	type MutingsRepository,
	type NotesRepository,
	type UserProfilesRepository,
	type UsersRepository,
	type MiChannel,
	type MiNote,
	type MiUser,
} from '@/models/_.js';

describe('SearchService', () => {
	type TestContext = {
		app: TestingModule;
		service: SearchService;
		cacheService: CacheService;
		idService: IdService;
		mutingsRepository: MutingsRepository;
		blockingsRepository: BlockingsRepository;
		usersRepository: UsersRepository;
		userProfilesRepository: UserProfilesRepository;
		notesRepository: NotesRepository;
		channelsRepository: ChannelsRepository;
		followingsRepository: FollowingsRepository;
		indexer?: (note: MiNote) => Promise<void>;
	};

	const meilisearchSettings = {
		searchableAttributes: [
			'text',
			'cw',
		],
		sortableAttributes: [
			'createdAt',
		],
		filterableAttributes: [
			'createdAt',
			'userId',
			'userHost',
			'channelId',
			'tags',
		],
		typoTolerance: {
			enabled: false,
		},
		pagination: {
			maxTotalHits: 10000,
		},
	};

	async function buildContext(configOverride?: Config): Promise<TestContext> {
		const builder = Test.createTestingModule({
			imports: [
				GlobalModule,
				CoreModule,
			],
		});

		if (configOverride) {
			builder.overrideProvider(DI.config).useValue(configOverride);
		}

		const app = await builder.compile();

		app.enableShutdownHooks();

		return {
			app,
			service: app.get(SearchService),
			cacheService: app.get(CacheService),
			idService: app.get(IdService),
			mutingsRepository: app.get(DI.mutingsRepository),
			blockingsRepository: app.get(DI.blockingsRepository),
			usersRepository: app.get(DI.usersRepository),
			userProfilesRepository: app.get(DI.userProfilesRepository),
			notesRepository: app.get(DI.notesRepository),
			channelsRepository: app.get(DI.channelsRepository),
			followingsRepository: app.get(DI.followingsRepository),
		};
	}

	async function cleanupContext(ctx: TestContext) {
		await ctx.notesRepository.createQueryBuilder().delete().execute();
		await ctx.mutingsRepository.createQueryBuilder().delete().execute();
		await ctx.blockingsRepository.createQueryBuilder().delete().execute();
		await ctx.followingsRepository.createQueryBuilder().delete().execute();
		await ctx.channelsRepository.createQueryBuilder().delete().execute();
		await ctx.userProfilesRepository.createQueryBuilder().delete().execute();
		await ctx.usersRepository.createQueryBuilder().delete().execute();
	}

	async function createUser(ctx: TestContext, data: Partial<MiUser> = {}) {
		const id = ctx.idService.gen();
		const username = data.username ?? `user_${id}`;
		const usernameLower = data.usernameLower ?? username.toLowerCase();

		const user = await ctx.usersRepository
			.insert({
				id,
				username,
				usernameLower,
				...data,
			})
			.then(x => ctx.usersRepository.findOneByOrFail(x.identifiers[0]));

		await ctx.userProfilesRepository.insert({
			userId: id,
		});

		return user;
	}

	async function createChannel(ctx: TestContext, user: MiUser, data: Partial<MiChannel> = {}) {
		const id = ctx.idService.gen();
		const channel = await ctx.channelsRepository
			.insert({
				id,
				userId: user.id,
				name: data.name ?? `channel_${id}`,
				...data,
			})
			.then(x => ctx.channelsRepository.findOneByOrFail(x.identifiers[0]));

		return channel;
	}

	async function createNote(ctx: TestContext, user: MiUser, data: Partial<MiNote> = {}, time?: number) {
		const id = time == null ? ctx.idService.gen() : ctx.idService.gen(time);
		const note = await ctx.notesRepository
			.insert({
				id,
				text: 'hello',
				userId: user.id,
				userHost: user.host,
				visibility: 'public',
				tags: [],
				...data,
			})
			.then(x => ctx.notesRepository.findOneByOrFail(x.identifiers[0]));

		if (ctx.indexer) {
			await ctx.indexer(note);
		}

		return note;
	}

	async function createFollowing(ctx: TestContext, follower: MiUser, followee: MiUser) {
		await ctx.followingsRepository.insert({
			id: ctx.idService.gen(),
			followerId: follower.id,
			followeeId: followee.id,
			followerHost: follower.host,
			followeeHost: followee.host,
		});
	}

	function clearUserCaches(ctx: TestContext, userId: MiUser['id']) {
		ctx.cacheService.userMutingsCache.delete(userId);
		ctx.cacheService.userBlockedCache.delete(userId);
		ctx.cacheService.userBlockingCache.delete(userId);
	}

	async function createMuting(ctx: TestContext, muter: MiUser, mutee: MiUser) {
		await ctx.mutingsRepository.insert({
			id: ctx.idService.gen(),
			muterId: muter.id,
			muteeId: mutee.id,
		});
		clearUserCaches(ctx, muter.id);
	}

	async function createBlocking(ctx: TestContext, blocker: MiUser, blockee: MiUser) {
		await ctx.blockingsRepository.insert({
			id: ctx.idService.gen(),
			blockerId: blocker.id,
			blockeeId: blockee.id,
		});
		clearUserCaches(ctx, blocker.id);
		clearUserCaches(ctx, blockee.id);
	}

	function defineSearchNoteTests(
		getCtx: () => TestContext,
		{
			supportsFollowersVisibility,
			sinceIdOrder,
		}: {
			supportsFollowersVisibility: boolean;
			sinceIdOrder: 'asc' | 'desc';
		},
	) {
		describe('searchNote', () => {
			test('filters notes by visibility (followers only visible to followers)', async () => {
				const ctx = getCtx();
				const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
				const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });

				const publicNote = await createNote(ctx, author, { text: 'hello public', visibility: 'public' });
				const followersNote = await createNote(ctx, author, { text: 'hello followers', visibility: 'followers' });

				const beforeFollow = await ctx.service.searchNote('hello', me, {}, { limit: 10 });
				expect(beforeFollow.map(note => note.id)).toEqual([publicNote.id]);

				await createFollowing(ctx, me, author);

				const afterFollow = await ctx.service.searchNote('hello', me, {}, { limit: 10 });
				const expectedIds = supportsFollowersVisibility
					? [followersNote.id, publicNote.id]
					: [publicNote.id];
				expect(afterFollow.map(note => note.id).sort()).toEqual(expectedIds.sort());
			});

			test('filters out suspended users via base note filtering', async () => {
				const ctx = getCtx();
				const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
				const active = await createUser(ctx, { username: 'active', usernameLower: 'active', host: null });
				const suspended = await createUser(ctx, { username: 'suspended', usernameLower: 'suspended', host: null, isSuspended: true });

				const activeNote = await createNote(ctx, active, { text: 'hello active', visibility: 'public' });
				await createNote(ctx, suspended, { text: 'hello suspended', visibility: 'public' });

				const result = await ctx.service.searchNote('hello', me, {}, { limit: 10 });
				expect(result.map(note => note.id)).toEqual([activeNote.id]);
			});

			test('filters by userId', async () => {
				const ctx = getCtx();
				const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
				const alice = await createUser(ctx, { username: 'alice', usernameLower: 'alice', host: null });
				const bob = await createUser(ctx, { username: 'bob', usernameLower: 'bob', host: null });

				const aliceNote = await createNote(ctx, alice, { text: 'hello alice', visibility: 'public' });
				await createNote(ctx, bob, { text: 'hello bob', visibility: 'public' });

				const result = await ctx.service.searchNote('hello', me, { userId: alice.id }, { limit: 10 });
				expect(result.map(note => note.id)).toEqual([aliceNote.id]);
			});

			test('filters by channelId', async () => {
				const ctx = getCtx();
				const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
				const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });
				const channelA = await createChannel(ctx, author, { name: 'channel-a' });
				const channelB = await createChannel(ctx, author, { name: 'channel-b' });

				const channelNote = await createNote(ctx, author, { text: 'hello channel', channelId: channelA.id, visibility: 'public' });
				await createNote(ctx, author, { text: 'hello other', channelId: channelB.id, visibility: 'public' });

				const result = await ctx.service.searchNote('hello', me, { channelId: channelA.id }, { limit: 10 });
				expect(result.map(note => note.id)).toEqual([channelNote.id]);
			});

			test('filters by host', async () => {
				const ctx = getCtx();
				const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
				const local = await createUser(ctx, { username: 'local', usernameLower: 'local', host: null });
				const remote = await createUser(ctx, { username: 'remote', usernameLower: 'remote', host: 'example.com' });

				const localNote = await createNote(ctx, local, { text: 'hello local', visibility: 'public' });
				const remoteNote = await createNote(ctx, remote, { text: 'hello remote', visibility: 'public', userHost: 'example.com' });

				const localResult = await ctx.service.searchNote('hello', me, { host: '.' }, { limit: 10 });
				expect(localResult.map(note => note.id)).toEqual([localNote.id]);

				const remoteResult = await ctx.service.searchNote('hello', me, { host: 'example.com' }, { limit: 10 });
				expect(remoteResult.map(note => note.id)).toEqual([remoteNote.id]);
			});

			describe('date range', () => {
				test('filters notes after rangeStartAt', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });

					const t1 = Date.now() - 3000;
					const t2 = Date.now() - 2000;
					const t3 = Date.now() - 1000;

					await createNote(ctx, author, { text: 'hello old' }, t1);
					const note2 = await createNote(ctx, author, { text: 'hello middle' }, t2);
					const note3 = await createNote(ctx, author, { text: 'hello new' }, t3);

					const result = await ctx.service.searchNote('hello', me, { rangeStartAt: t2 }, { limit: 10 });
					expect(result.map(note => note.id)).toEqual([note3.id, note2.id]);
				});

				test('filters notes before rangeEndAt', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });

					const t1 = Date.now() - 3000;
					const t2 = Date.now() - 2000;
					const t3 = Date.now() - 1000;

					const note1 = await createNote(ctx, author, { text: 'hello old' }, t1);
					const note2 = await createNote(ctx, author, { text: 'hello middle' }, t2);
					await createNote(ctx, author, { text: 'hello new' }, t3);

					const result = await ctx.service.searchNote('hello', me, { rangeEndAt: t2 }, { limit: 10 });
					expect(result.map(note => note.id)).toEqual([note2.id, note1.id]);
				});

				test('filters notes between rangeStartAt and rangeEndAt', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });

					const t1 = Date.now() - 4000;
					const t2 = Date.now() - 3000;
					const t3 = Date.now() - 2000;
					const t4 = Date.now() - 1000;

					await createNote(ctx, author, { text: 'hello old' }, t1);
					const note2 = await createNote(ctx, author, { text: 'hello middle' }, t2);
					const note3 = await createNote(ctx, author, { text: 'hello newer' }, t3);
					await createNote(ctx, author, { text: 'hello new' }, t4);

					const result = await ctx.service.searchNote('hello', me, { rangeStartAt: t2, rangeEndAt: t3 }, { limit: 10 });
					expect(result.map(note => note.id)).toEqual([note3.id, note2.id]);
				});

				test('keeps pagination within date range when sinceId and untilId are outside range', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });

					const t1 = Date.now() - 8000;
					const t2 = Date.now() - 7000;
					const t3 = Date.now() - 6000;
					const t4 = Date.now() - 5000;
					const t5 = Date.now() - 4000;
					const t6 = Date.now() - 3000;
					const t7 = Date.now() - 2000;
					const t8 = Date.now() - 1000;

					await createNote(ctx, author, { text: 'hello outside oldest' }, t1);
					const sinceCursor = await createNote(ctx, author, { text: 'hello since cursor before range' }, t2);
					const beforeRange = await createNote(ctx, author, { text: 'hello before range but after since' }, t3);
					const note4 = await createNote(ctx, author, { text: 'hello range old' }, t4);
					const note5 = await createNote(ctx, author, { text: 'hello range middle' }, t5);
					const note6 = await createNote(ctx, author, { text: 'hello range new' }, t6);
					const afterRange = await createNote(ctx, author, { text: 'hello after range but before until' }, t7);
					const untilCursor = await createNote(ctx, author, { text: 'hello until cursor after range' }, t8);

					const result = await ctx.service.searchNote(
						'hello',
						me,
						{ rangeStartAt: t4, rangeEndAt: t6 },
						{ limit: 10, sinceId: sinceCursor.id, untilId: untilCursor.id },
					);
					const resultIds = result.map(note => note.id);
					expect(resultIds).toEqual([note6.id, note5.id, note4.id]);
					expect(resultIds).not.toContain(beforeRange.id);
					expect(resultIds).not.toContain(afterRange.id);
				});

				test('uses sinceId and untilId as pagination boundaries inside date range', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });

					const t1 = Date.now() - 8000;
					const t2 = Date.now() - 7000;
					const t3 = Date.now() - 6000;
					const t4 = Date.now() - 5000;
					const t5 = Date.now() - 4000;
					const t6 = Date.now() - 3000;
					const t7 = Date.now() - 2000;
					const t8 = Date.now() - 1000;

					await createNote(ctx, author, { text: 'hello before range' }, t1);
					const rangeOldest = await createNote(ctx, author, { text: 'hello range oldest' }, t2);
					const sinceCursor = await createNote(ctx, author, { text: 'hello since cursor in range' }, t3);
					const note4 = await createNote(ctx, author, { text: 'hello page old' }, t4);
					const note5 = await createNote(ctx, author, { text: 'hello page new' }, t5);
					const untilCursor = await createNote(ctx, author, { text: 'hello until cursor in range' }, t6);
					const rangeNewest = await createNote(ctx, author, { text: 'hello range newest' }, t7);
					await createNote(ctx, author, { text: 'hello after range' }, t8);

					const result = await ctx.service.searchNote(
						'hello',
						me,
						{ rangeStartAt: t2, rangeEndAt: t7 },
						{ limit: 10, sinceId: sinceCursor.id, untilId: untilCursor.id },
					);
					const resultIds = result.map(note => note.id);
					expect(resultIds).toEqual([note5.id, note4.id]);
					expect(resultIds).not.toContain(rangeOldest.id);
					expect(resultIds).not.toContain(rangeNewest.id);
				});
			});

			describe('muting and blocking', () => {
				test('filters out muted users', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const muted = await createUser(ctx, { username: 'muted', usernameLower: 'muted', host: null });
					const other = await createUser(ctx, { username: 'other', usernameLower: 'other', host: null });

					await createNote(ctx, muted, { text: 'hello muted', visibility: 'public' });
					const otherNote = await createNote(ctx, other, { text: 'hello other', visibility: 'public' });

					await createMuting(ctx, me, muted);

					const result = await ctx.service.searchNote('hello', me, {}, { limit: 10 });

					expect(result.map(note => note.id)).toEqual([otherNote.id]);
				});

				test('filters out users who block me', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const blocker = await createUser(ctx, { username: 'blocker', usernameLower: 'blocker', host: null });
					const other = await createUser(ctx, { username: 'other', usernameLower: 'other', host: null });

					await createNote(ctx, blocker, { text: 'hello blocker', visibility: 'public' });
					const otherNote = await createNote(ctx, other, { text: 'hello other', visibility: 'public' });

					await createBlocking(ctx, blocker, me);

					const result = await ctx.service.searchNote('hello', me, {}, { limit: 10 });

					expect(result.map(note => note.id)).toEqual([otherNote.id]);
				});

				test('filters no out users I block', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const blocked = await createUser(ctx, { username: 'blocked', usernameLower: 'blocked', host: null });
					const other = await createUser(ctx, { username: 'other', usernameLower: 'other', host: null });

					const blockedNote = await createNote(ctx, blocked, { text: 'hello blocked', visibility: 'public' });
					const otherNote = await createNote(ctx, other, { text: 'hello other', visibility: 'public' });

					await createBlocking(ctx, me, blocked);

					const result = await ctx.service.searchNote('hello', me, {}, { limit: 10 });
					expect(result.map(note => note.id).sort()).toEqual([otherNote.id, blockedNote.id].sort());
				});
			});

			describe('pagination', () => {
				test('paginates with sinceId', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });

					const t1 = Date.now() - 3000;
					const t2 = Date.now() - 2000;
					const t3 = Date.now() - 1000;

					const note1 = await createNote(ctx, author, { text: 'hello' }, t1);
					const note2 = await createNote(ctx, author, { text: 'hello' }, t2);
					const note3 = await createNote(ctx, author, { text: 'hello' }, t3);

					const result = await ctx.service.searchNote('hello', me, {}, { limit: 10, sinceId: note1.id });

					const expected = sinceIdOrder === 'asc'
						? [note2.id, note3.id]
						: [note3.id, note2.id];
					expect(result.map(note => note.id)).toEqual(expected);
				});

				test('paginates with untilId', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });

					const t1 = Date.now() - 3000;
					const t2 = Date.now() - 2000;
					const t3 = Date.now() - 1000;

					const note1 = await createNote(ctx, author, { text: 'hello' }, t1);
					const note2 = await createNote(ctx, author, { text: 'hello' }, t2);
					const note3 = await createNote(ctx, author, { text: 'hello' }, t3);

					const result = await ctx.service.searchNote('hello', me, {}, { limit: 10, untilId: note3.id });

					expect(result.map(note => note.id)).toEqual([note2.id, note1.id]);
				});

				test('paginates with sinceId and untilId together', async () => {
					const ctx = getCtx();
					const me = await createUser(ctx, { username: 'me', usernameLower: 'me', host: null });
					const author = await createUser(ctx, { username: 'author', usernameLower: 'author', host: null });

					const t1 = Date.now() - 4000;
					const t2 = Date.now() - 3000;
					const t3 = Date.now() - 2000;
					const t4 = Date.now() - 1000;

					const note1 = await createNote(ctx, author, { text: 'hello' }, t1);
					const note2 = await createNote(ctx, author, { text: 'hello' }, t2);
					const note3 = await createNote(ctx, author, { text: 'hello' }, t3);
					const note4 = await createNote(ctx, author, { text: 'hello' }, t4);

					const result = await ctx.service.searchNote('hello', me, {}, { limit: 10, sinceId: note1.id, untilId: note4.id });

					expect(result.map(note => note.id)).toEqual([note3.id, note2.id]);
				});
			});
		});
	}

	describe('sqlLike', () => {
		let ctx: TestContext;

		beforeAll(async () => {
			ctx = await buildContext();
		});

		afterAll(async () => {
			await ctx.app.close();
		});

		afterEach(async () => {
			await cleanupContext(ctx);
		});

		defineSearchNoteTests(() => ctx, { supportsFollowersVisibility: true, sinceIdOrder: 'asc' });
	});

	describe('notes/search-by-tag', () => {
		let ctx: TestContext;
		let endpoint: SearchByTag;

		beforeAll(async () => {
			ctx = await buildContext();
			endpoint = new SearchByTag(ctx.notesRepository, {
				packMany: async (notes: MiNote[]) => notes,
			} as never, ctx.app.get(QueryService));
		});

		afterEach(async () => {
			await cleanupContext(ctx);
		});

		afterAll(async () => {
			await ctx.app.close();
		});

		test('normalizes a single tag and applies visibility and attachment filters before the limit', async () => {
			const author = await createUser(ctx);
			const t = Date.now() - 60_000;
			const older = await createNote(ctx, author, { tags: ['test'] }, t);
			const reply = await createNote(ctx, author, {
				tags: ['test', 'example'], replyId: older.id, replyUserId: author.id, fileIds: [ctx.idService.gen()],
			}, t + 100);
			const newer = await createNote(ctx, author, { tags: ['test'], hasPoll: true }, t + 200);
			await createNote(ctx, author, { tags: ['test'], visibility: 'followers' }, t + 300);
			await createNote(ctx, author, { tags: ['testing'] }, t + 400);
			const search = (extra = {}): Promise<MiNote[]> => endpoint.exec({ tag: 'ＴeＳt', limit: 1, ...extra }, null, null);
			expect((await search()).map(n => n.id)).toEqual([newer.id]);
			const files = await search({ withFiles: true });
			expect(files.map(n => n.id)).toEqual([reply.id]);
			expect(files[0].reply?.user?.id).toBe(author.id);
			expect((await search({ reply: false, poll: false })).map(n => n.id)).toEqual([older.id]);
			expect((await search({ poll: true })).map(n => n.id)).toEqual([newer.id]);
			expect((await search({ untilDate: t + 150 })).map(n => n.id)).toEqual([reply.id]);
			expect((await search({ sinceDate: t + 50, limit: 10 })).map(n => n.id)).toEqual([reply.id, newer.id]);
			expect((await search({ sinceId: older.id, untilId: newer.id })).map(n => n.id)).toEqual([reply.id]);
			expect(await search({ tag: 'none' })).toEqual([]);
		});

		test('keeps visitor policy, quote hydration and multi-tag queries separate', async () => {
			const meta = ctx.app.get(DI.meta);
			const previous = meta.ugcVisibilityForVisitor;
			try {
				const author = await createUser(ctx);
				const remote = await createUser(ctx, { host: 'remote.example' });
				const t = Date.now() - 60_000;
				const original = await createNote(ctx, author, { tags: ['original'] }, t);
				const quote = await createNote(ctx, author, {
					tags: ['tag', 'pair'], renoteId: original.id, renoteUserId: author.id,
				}, t + 1);
				const other = await createNote(ctx, remote, { tags: ['tag'] }, t + 2);
				const page = (filters = {}): Promise<MiNote[]> => endpoint.exec({ tag: 'tag', limit: 1, ...filters }, null, null);
				meta.ugcVisibilityForVisitor = 'all';
				expect((await page({ renote: false })).map(n => n.id)).toEqual([other.id]);
				const quotes = await page({ renote: true });
				expect(quotes.map(n => n.id)).toEqual([quote.id]);
				expect(quotes[0].renote?.user?.id).toBe(author.id);
				const pair: MiNote[] = await endpoint.exec({ query: [['tag', 'pair']] }, null, null);
				expect(pair.map(n => n.id)).toEqual([quote.id]);
				meta.ugcVisibilityForVisitor = 'local';
				expect((await page()).map(n => n.id)).toEqual([quote.id]);
				meta.ugcVisibilityForVisitor = 'none';
				expect(await page()).toEqual([]);
			} finally {
				meta.ugcVisibilityForVisitor = previous;
			}
		});

		test('skips the query or packing if the client has already disconnected', async () => {
			const socket = { destroyed: true };
			const getMany = vi.spyOn(SelectQueryBuilder.prototype, 'getMany').mockImplementation(async () => {
				socket.destroyed = true;
				return [{ id: 'unpacked' }];
			});
			const run = () => endpoint.exec({ tag: 'test' }, null, null, undefined, undefined, undefined, { socket } as never);
			try {
				expect(await run()).toEqual([]);
				expect(getMany).not.toHaveBeenCalled();
				socket.destroyed = false;
				expect(await run()).toEqual([]);
				expect(getMany).toHaveBeenCalledOnce();
			} finally {
				getMany.mockRestore();
			}
		});

		test('fills both directions beyond 512 muted or blocked matches without leaking excluded notes', async () => {
			const viewer = await createUser(ctx) as MiLocalUser;
			const author = await createUser(ctx);
			const muted = await createUser(ctx);
			const blocked = await createUser(ctx);
			await createMuting(ctx, viewer, muted);
			await createBlocking(ctx, blocked, viewer);
			const t = Date.now() - 60_000;
			const older = await createNote(ctx, author, { tags: ['boundary'] }, t);
			await ctx.notesRepository.insert(Array.from({ length: 520 }, (_, i) => ({
				id: ctx.idService.gen(t + i + 1),
				userId: i % 2 ? muted.id : blocked.id,
				visibility: 'public' as const,
				tags: ['boundary'],
			})));
			const newer = await createNote(ctx, author, { tags: ['boundary'] }, t + 521);
			const search = (extra = {}): Promise<MiNote[]> => endpoint.exec({ tag: 'boundary', limit: 2, ...extra }, viewer, null);
			expect((await search()).map(n => n.id)).toEqual([newer.id, older.id]);
			expect((await search({ untilId: newer.id })).map(n => n.id)).toEqual([older.id]);
			expect((await search({ sinceId: older.id })).map(n => n.id)).toEqual([newer.id]);
			expect(await search({ sinceId: older.id, untilId: newer.id })).toEqual([]);
		});
	});

	// 通常の CI は標準の PostgreSQL。PGroonga のあるテスト DB では拡張を有効にし、
	// TEST_PGROONGA=1 で同じ可視性・ページ境界のテストを実行する。
	describe.skipIf(process.env.TEST_PGROONGA !== '1')('sqlPgroonga', () => {
		let ctx: TestContext;

		beforeAll(async () => {
			ctx = await buildContext({ ...loadConfig(), fulltextSearch: { provider: 'sqlPgroonga' } });
			await ctx.notesRepository.query('CREATE INDEX test_search_note_pgroonga ON note USING pgroonga (text)');
		});

		afterAll(async () => {
			if (ctx) {
				await ctx.notesRepository.query('DROP INDEX IF EXISTS test_search_note_pgroonga');
				await ctx.app.close();
			}
		});

		afterEach(async () => {
			await cleanupContext(ctx);
		});

		defineSearchNoteTests(() => ctx, { supportsFollowersVisibility: true, sinceIdOrder: 'asc' });

		test('fills visitor pages after filtering and hydrates the reply and renote authors', async () => {
			const author = await createUser(ctx);
			const suspended = await createUser(ctx, { isSuspended: true });
			const t = Date.now() - 60_000;
			const older = await createNote(ctx, author, { text: '検索テスト' }, t);
			const original = await createNote(ctx, author, { text: 'original' }, t + 1);
			const reply = await createNote(ctx, author, { text: '検索テスト', replyId: original.id, replyUserId: author.id }, t + 2);
			const quote = await createNote(ctx, author, { text: '検索テスト', renoteId: original.id, renoteUserId: author.id }, t + 3);
			await createNote(ctx, suspended, { text: '検索テスト' }, t + 4);
			await createNote(ctx, author, { text: '検索テスト', visibility: 'followers' }, t + 5);
			await createNote(ctx, author, { text: '検索テスト', visibility: 'specified' }, t + 6);

			const first = await ctx.service.searchNote('検索テスト', null, {}, { limit: 2 });
			expect(first.map(n => n.id)).toEqual([quote.id, reply.id]);
			expect(first[0].renote?.user?.id).toBe(author.id);
			expect(first[1].reply?.user?.id).toBe(author.id);
			const next = await ctx.service.searchNote('検索テスト', null, {}, { limit: 2, untilId: reply.id });
			expect(next.map(n => n.id)).toEqual([older.id]);
		});

		test('continues past a full window of excluded hits in both directions', async () => {
			const viewer = await createUser(ctx);
			const author = await createUser(ctx);
			const muted = await createUser(ctx);
			await createMuting(ctx, viewer, muted);
			const t = Date.now() - 60_000;
			const older = await createNote(ctx, author, { text: 'boundary' }, t);
			await ctx.notesRepository.insert(Array.from({ length: 520 }, (_, i) => ({
				id: ctx.idService.gen(t + i + 1),
				userId: muted.id,
				visibility: 'public' as const,
				tags: [],
				text: 'boundary',
			})));
			const newer = await createNote(ctx, author, { text: 'boundary' }, t + 521);

			const both = await ctx.service.searchNote('boundary', viewer, {}, { limit: 2 });
			expect(both.map(n => n.id)).toEqual([newer.id, older.id]);
			const next = await ctx.service.searchNote('boundary', viewer, {}, { limit: 1, untilId: newer.id });
			expect(next.map(n => n.id)).toEqual([older.id]);
			const since = await ctx.service.searchNote('boundary', viewer, {}, { limit: 1, sinceId: older.id });
			expect(since.map(n => n.id)).toEqual([newer.id]);
			const between = await ctx.service.searchNote('boundary', viewer, {}, { limit: 2, sinceId: older.id, untilId: newer.id });
			expect(between).toEqual([]);
		});

		test('applies visitor restrictions and blocked hosts before choosing a page', async () => {
			const meta = ctx.app.get(DI.meta);
			const original = { ugcVisibilityForVisitor: meta.ugcVisibilityForVisitor, blockedHosts: meta.blockedHosts };
			try {
				const local = await createUser(ctx);
				const remote = await createUser(ctx, { host: 'remote.example' });
				const t = Date.now() - 60_000;
				const older = await createNote(ctx, local, { text: 'visitor' }, t);
				await createNote(ctx, remote, { text: 'visitor' }, t + 1);
				const getIds = async () => (await ctx.service.searchNote('visitor', null, {}, { limit: 1 })).map(n => n.id);
				meta.ugcVisibilityForVisitor = 'local';
				expect(await getIds()).toEqual([older.id]);
				meta.ugcVisibilityForVisitor = 'all';
				meta.blockedHosts = ['remote.example'];
				expect(await getIds()).toEqual([older.id]);
				meta.ugcVisibilityForVisitor = 'none';
				expect(await getIds()).toEqual([]);
			} finally {
				Object.assign(meta, original);
			}
		});
	});

	describe('meilisearch', () => {
		let ctx: TestContext;
		let meilisearch: Meilisearch;
		let meilisearchIndex: Index;
		let meiliConfig: Config;

		beforeAll(async () => {
			const baseConfig = loadConfig();
			meiliConfig = {
				...baseConfig,
				fulltextSearch: {
					provider: 'meilisearch',
				},
				meilisearch: {
					host: '127.0.0.1',
					port: process.env.MK_TEST_MEILISEARCH_PORT ?? '57712',
					apiKey: '',
					index: 'test-search-service',
					scope: 'global',
					ssl: false,
				},
			};

			ctx = await buildContext(meiliConfig);
			meilisearch = ctx.app.get(DI.meilisearch) as Meilisearch;
			meilisearchIndex = meilisearch.index(`${meiliConfig.meilisearch!.index}---notes`);

			const settingsTask = await meilisearchIndex.updateSettings(meilisearchSettings);
			await meilisearch.tasks.waitForTask(settingsTask.taskUid);

			const clearTask = await meilisearchIndex.deleteAllDocuments();
			await meilisearch.tasks.waitForTask(clearTask.taskUid);

			ctx.indexer = async (note: MiNote) => {
				if (note.text == null && note.cw == null) return;
				if (!['home', 'public'].includes(note.visibility)) return;
				if (meiliConfig.meilisearch?.scope === 'local' && note.userHost != null) return;

				const task = await meilisearchIndex.addDocuments([{
					id: note.id,
					createdAt: ctx.idService.parse(note.id).date.getTime(),
					userId: note.userId,
					userHost: note.userHost,
					channelId: note.channelId,
					cw: note.cw,
					text: note.text,
					tags: note.tags,
				}], {
					primaryKey: 'id',
				});
				await meilisearch.tasks.waitForTask(task.taskUid);
			};
		});

		afterAll(async () => {
			await ctx.app.close();
		});

		afterEach(async () => {
			await cleanupContext(ctx);
			const clearTask = await meilisearchIndex.deleteAllDocuments();
			await meilisearch.tasks.waitForTask(clearTask.taskUid);
		});

		defineSearchNoteTests(() => ctx, { supportsFollowersVisibility: false, sinceIdOrder: 'desc' });
	});
});
