/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { CustomEmojiService } from '@/core/CustomEmojiService.js';
import { MetaEntityService } from '@/core/entities/MetaEntityService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import FederationChart from '@/core/chart/charts/federation.js';
import Chart from '@/core/chart/core.js';
import { HtmlTemplateService } from '@/server/web/HtmlTemplateService.js';
import { BasePage } from '@/server/web/views/base.js';
import type { MiNote } from '@/models/Note.js';
import type { MiUser } from '@/models/User.js';

function createNoteFixture(overrides: Partial<MiNote> = {}): MiNote {
	return {
		id: '9a00000001',
		userId: 'u1',
		userHost: null,
		user: { id: 'u1', username: 'alice', host: null, emojis: [] } as unknown as MiUser,
		text: 'hello',
		cw: null,
		visibility: 'public',
		localOnly: false,
		reactionAcceptance: null,
		visibleUserIds: [],
		renoteCount: 0,
		repliesCount: 0,
		reactions: { '❤️': 1 },
		reactionAndUserPairCache: ['me1/❤️'],
		emojis: [],
		tags: [],
		fileIds: [],
		replyId: null,
		replyUserId: null,
		reply: undefined,
		renoteId: null,
		renoteUserId: null,
		renote: undefined,
		channelId: null,
		channel: undefined,
		mentions: [],
		hasPoll: false,
		uri: null,
		url: null,
		clippedCount: 0,
		name: null,
		updatedAt: null,
		updatedAtHistory: null,
		noteEditHistory: [],
		...overrides,
	} as unknown as MiNote;
}

describe('NoteEntityService performance optimizations', () => {
	function createNoteEntityService(enableReactionsBuffering = false) {
		const noteReactionsRepository = {
			findBy: vi.fn().mockResolvedValue([]),
			findOneBy: vi.fn().mockResolvedValue(null),
			find: vi.fn().mockResolvedValue([]),
		};
		const channelsRepository = {
			findBy: vi.fn().mockResolvedValue([]),
			findOneBy: vi.fn().mockResolvedValue(null),
		};
		const pollsRepository = {
			findBy: vi.fn().mockResolvedValue([]),
			findOneByOrFail: vi.fn().mockResolvedValue({
				multiple: false,
				expiresAt: null,
				choices: ['A', 'B'],
				votes: [1, 2],
			}),
		};
		const pollVotesRepository = {
			findBy: vi.fn().mockResolvedValue([{ choice: 1 }]),
		};
		const userEntityService = {
			packMany: vi.fn(async (users: (MiUser | string)[]) => users.map(u => ({
				id: typeof u === 'string' ? u : u.id,
				username: typeof u === 'string' ? u : u.username,
				host: null,
				requireSigninToViewContents: undefined,
				makeNotesFollowersOnlyBefore: undefined,
				makeNotesHiddenBefore: undefined,
			}))),
			pack: vi.fn(async (u: MiUser | string) => ({
				id: typeof u === 'string' ? u : u.id,
				username: typeof u === 'string' ? u : u.username,
				host: null,
			})),
		};
		const customEmojiService = {
			prefetchEmojis: vi.fn().mockResolvedValue(undefined),
			populateEmojis: vi.fn().mockResolvedValue({}),
			parseEmojiStr: vi.fn().mockReturnValue({ name: null, host: null }),
		};
		const driveFileEntityService = {
			packManyByIdsMap: vi.fn().mockResolvedValue(new Map()),
			packManyByIds: vi.fn().mockResolvedValue([]),
		};
		const reactionService = {
			convertLegacyReaction: (r: string) => r,
			convertLegacyReactions: (rs: Record<string, number>) => rs,
			decodeReaction: () => ({ reaction: '', name: null, host: null }),
		};
		const reactionsBufferingService = {
			getMany: vi.fn().mockResolvedValue(new Map()),
			get: vi.fn().mockResolvedValue({ deltas: {}, pairs: [] }),
			mergeReactions: (base: Record<string, number>) => base,
		};
		const cacheService = {
			userMutingsCache: { fetch: vi.fn().mockResolvedValue(new Set()) },
			userFollowingsCache: { fetch: vi.fn().mockResolvedValue({}) },
		};
		const idService = {
			parse: () => ({ date: new Date('2026-01-01T00:00:00Z') }),
			gen: () => '9a00000099',
		};

		const service = new NoteEntityService(
			{
				get: (name: string) => ({
					UserEntityService: userEntityService,
					DriveFileEntityService: driveFileEntityService,
					CustomEmojiService: customEmojiService,
					ReactionService: reactionService,
					ReactionsBufferingService: reactionsBufferingService,
					IdService: idService,
					CacheService: cacheService,
				}[name]),
			} as any,
			{ enableReactionsBuffering, ugcVisibilityForVisitor: 'all' } as any,
			{} as any,
			{} as any,
			{} as any,
			pollsRepository as any,
			pollVotesRepository as any,
			noteReactionsRepository as any,
			channelsRepository as any,
		);
		service.onModuleInit();

		return {
			service,
			noteReactionsRepository,
			channelsRepository,
			pollsRepository,
			pollVotesRepository,
			userEntityService,
		};
	}

	test('packMany avoids N+1 note_reaction queries when pair cache covers counts', async () => {
		const { service, noteReactionsRepository } = createNoteEntityService(false);
		const notes = [
			createNoteFixture({ id: 'n1', reactions: { '❤️': 1 }, reactionAndUserPairCache: ['me1/❤️'] }),
			createNoteFixture({ id: 'n2', reactions: { '👍': 2 }, reactionAndUserPairCache: ['me1/👍', 'u2/👍'] }),
		];

		const packed = await service.packMany(notes, { id: 'me1' });
		expect(packed[0].myReaction).toBe('❤️');
		expect((packed[0] as any).myReactions).toEqual(['❤️']);
		expect(packed[1].myReaction).toBe('👍');
		expect((packed[1] as any).myReactions).toEqual(['👍']);
		expect(noteReactionsRepository.findBy).not.toHaveBeenCalled();
		expect(noteReactionsRepository.findOneBy).not.toHaveBeenCalled();
	});

	test('packMany batches note_reaction lookups into one query when buffering is enabled', async () => {
		const { service, noteReactionsRepository } = createNoteEntityService(true);
		noteReactionsRepository.findBy.mockResolvedValue([
			{ noteId: 'n1', userId: 'me1', reaction: '❤️' },
			{ noteId: 'n1', userId: 'me1', reaction: '🔥' },
		]);
		const notes = [
			createNoteFixture({ id: 'n1', reactions: { '❤️': 1, '🔥': 1 }, reactionAndUserPairCache: [] }),
			createNoteFixture({ id: 'n2', reactions: { '👍': 1 }, reactionAndUserPairCache: [] }),
		];

		const packed = await service.packMany(notes, { id: 'me1' });
		expect(noteReactionsRepository.findBy).toHaveBeenCalledTimes(1);
		expect(packed[0].myReaction).toBe('❤️');
		expect((packed[0] as any).myReactions).toEqual(['❤️', '🔥']);
		expect(packed[1].myReaction).toBeUndefined();
		expect((packed[1] as any).myReactions).toBeUndefined();
	});

	test('packMany passes joined reply/renote users as objects without duplicating authors and batches missing channels', async () => {
		const { service, userEntityService, channelsRepository } = createNoteEntityService(false);
		channelsRepository.findBy.mockResolvedValue([
			{ id: 'ch1', name: 'General', color: '#86b300', isSensitive: false, allowRenoteToExternal: true, userId: 'u1' },
		]);

		const author = { id: 'u1', username: 'alice', host: null, emojis: [] } as unknown as MiUser;
		const replyAuthor = { id: 'u2', username: 'bob', host: null, emojis: [] } as unknown as MiUser;
		const renoteAuthor = { id: 'u3', username: 'carol', host: null, emojis: [] } as unknown as MiUser;

		const notes = [
			createNoteFixture({
				id: 'n1',
				userId: 'u1',
				user: author,
				channelId: 'ch1',
				channel: null,
				replyId: 'r1',
				replyUserId: 'u2',
				reply: createNoteFixture({ id: 'r1', userId: 'u2', user: replyAuthor, reactions: {}, reactionAndUserPairCache: [] }),
			}),
			createNoteFixture({
				id: 'n2',
				userId: 'u1',
				user: author,
				channelId: 'ch1',
				channel: null,
				renoteId: 'rn1',
				renoteUserId: 'u3',
				renote: createNoteFixture({ id: 'rn1', userId: 'u3', user: renoteAuthor, reactions: {}, reactionAndUserPairCache: [] }),
			}),
		];

		const packed = await service.packMany(notes, null);
		expect(userEntityService.packMany).toHaveBeenCalledTimes(1);
		const passedUsers = userEntityService.packMany.mock.calls[0][0];
		expect(passedUsers).toEqual([author, replyAuthor, renoteAuthor]);
		expect(channelsRepository.findBy).toHaveBeenCalledTimes(1);
		expect(channelsRepository.findOneBy).not.toHaveBeenCalled();
		expect(packed[0].channel?.name).toBe('General');
		expect(packed[1].channel?.name).toBe('General');
	});

	test('packMany batches polls and scopes votes to the viewer, including repeated renotes', async () => {
		const { service, pollsRepository, pollVotesRepository } = createNoteEntityService(false);
		const notes = Array.from({ length: 10 }, (_, i) => createNoteFixture({ id: `p${i}`, hasPoll: true }));
		const polls = notes.map(n => ({
			noteId: n.id, multiple: n.id === 'p1', expiresAt: null, choices: ['A', 'B'], votes: [1, 2],
		}));
		pollsRepository.findBy.mockResolvedValue(polls.reverse());
		pollVotesRepository.findBy.mockResolvedValue([
			{ noteId: 'p0', choice: 1 }, { noteId: 'p1', choice: 0 }, { noteId: 'p1', choice: 1 },
		]);
		const renote = createNoteFixture({ renoteId: 'p0', renote: notes[0] });
		const packed = await service.packMany([...notes, renote], { id: 'me1' });
		expect(pollsRepository.findBy).toHaveBeenCalledTimes(1);
		expect(pollsRepository.findOneByOrFail).not.toHaveBeenCalled();
		expect(pollVotesRepository.findBy.mock.calls).toEqual([[{ userId: 'me1', noteId: expect.anything() }]]);
		expect(packed[0].poll?.choices.map(c => c.isVoted)).toEqual([false, true]);
		expect(packed[1].poll?.choices.map(c => c.isVoted)).toEqual([true, true]);
		expect(packed[2].poll?.choices.map(c => c.isVoted)).toEqual([false, false]);
		expect(packed[10].renote?.poll).toEqual(packed[0].poll);

		const guest = await service.packMany(notes, null);
		expect(guest[0].poll?.choices.map(c => c.isVoted)).toEqual([false, false]);
		expect(pollVotesRepository.findBy).toHaveBeenCalledTimes(1);
	});

	test('shallow replies do not trigger poll queries', async () => {
		const { service, pollsRepository, pollVotesRepository } = createNoteEntityService(false);
		const reply = createNoteFixture({ id: 'reply', hasPoll: true });
		await service.packMany([createNoteFixture({ replyId: reply.id, reply })], { id: 'me1' });
		expect(pollsRepository.findBy).not.toHaveBeenCalled();
		expect(pollVotesRepository.findBy).not.toHaveBeenCalled();
	});

	test('pack resolves poll and pollVotes concurrently', async () => {
		const { service, pollsRepository, pollVotesRepository } = createNoteEntityService(false);
		const note = createNoteFixture({ id: 'poll1', hasPoll: true, reactions: {}, reactionAndUserPairCache: [] });

		const packed = await service.pack(note, { id: 'me1' });
		expect(pollsRepository.findOneByOrFail).toHaveBeenCalledTimes(1);
		expect(pollVotesRepository.findBy).toHaveBeenCalledTimes(1);
		expect(packed.poll?.choices).toEqual([
			{ text: 'A', votes: 1, isVoted: false },
			{ text: 'B', votes: 2, isVoted: true },
		]);
	});
});

describe('CustomEmojiService prefetchEmojis & localEmojisCache invalidation', () => {
	test('negative-caches missing remote emojis and skips duplicate queries', async () => {
		const listeners = new Map<string, ((...args: any[]) => void)[]>();
		const redisClient = {
			get: vi.fn().mockResolvedValue(null),
			set: vi.fn().mockResolvedValue('OK'),
			del: vi.fn().mockResolvedValue(1),
		};
		const redisForSub = {
			on: vi.fn((event: string, fn: (...args: any[]) => void) => {
				listeners.set(event, [...(listeners.get(event) ?? []), fn]);
			}),
			off: vi.fn(),
			emit: (event: string, ...args: any[]) => {
				for (const fn of listeners.get(event) ?? []) fn(...args);
			},
		};
		const emojisRepository = {
			find: vi.fn().mockResolvedValue([
				{ name: 'found', host: 'remote.example', originalUrl: 'https://remote.example/found.png', publicUrl: 'https://remote.example/found.png' },
			]),
		};

		const service = new CustomEmojiService(
			redisClient as any,
			redisForSub as any,
			emojisRepository as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{ publishInternalEvent: vi.fn() } as any,
			{} as any,
		);

		try {
			await service.prefetchEmojis([
				{ name: 'found', host: 'remote.example' },
				{ name: 'missing', host: 'remote.example' },
				{ name: 'missing', host: 'remote.example' },
			]);
			expect(emojisRepository.find).toHaveBeenCalledTimes(1);

			await service.prefetchEmojis([
				{ name: 'found', host: 'remote.example' },
				{ name: 'missing', host: 'remote.example' },
			]);
			expect(emojisRepository.find).toHaveBeenCalledTimes(1);

			const clearSpy = vi.spyOn(service.localEmojisCache, 'clearMemoryCache');
			redisForSub.emit('message', 'host', JSON.stringify({
				channel: 'internal',
				message: { type: 'localEmojisUpdated', body: null },
			}));
			expect(clearSpy).toHaveBeenCalledTimes(1);
		} finally {
			service.dispose();
		}
	});
});

describe('MetaEntityService ads cache', () => {
	test('caches ads in memory, filters by active window/dayOfWeek, and invalidates on adsUpdated', async () => {
		const listeners = new Map<string, ((...args: any[]) => void)[]>();
		const redisForSub = {
			on: vi.fn((event: string, fn: (...args: any[]) => void) => {
				listeners.set(event, [...(listeners.get(event) ?? []), fn]);
			}),
			off: vi.fn(),
			emit: (event: string, ...args: any[]) => {
				for (const fn of listeners.get(event) ?? []) fn(...args);
			},
		};
		const now = Date.now();
		const adsRepository = {
			find: vi.fn().mockResolvedValue([
				{
					id: 'active-ad',
					url: 'https://example.com/1',
					place: 'square',
					ratio: 1,
					imageUrl: 'https://example.com/1.png',
					dayOfWeek: 0,
					isSensitive: false,
					startsAt: new Date(now - 60_000),
					expiresAt: new Date(now + 60_000),
				},
				{
					id: 'expired-ad',
					url: 'https://example.com/2',
					place: 'square',
					ratio: 1,
					imageUrl: 'https://example.com/2.png',
					dayOfWeek: 0,
					isSensitive: false,
					startsAt: new Date(now - 120_000),
					expiresAt: new Date(now - 1_000),
				},
			]),
		};

		const service = new MetaEntityService(
			{ url: 'https://local.example', version: '1.0.0', maxFileSize: 1024 } as any,
			{ policies: {}, federation: 'all' } as any,
			redisForSub as any,
			adsRepository as any,
			{} as any,
		);

		try {
			const packed1 = await service.pack();
			const packed2 = await service.pack();
			expect(adsRepository.find).toHaveBeenCalledTimes(1);
			expect(packed1.ads.map(a => a.id)).toEqual(['active-ad']);
			expect(packed2.ads.map(a => a.id)).toEqual(['active-ad']);

			redisForSub.emit('message', 'host', JSON.stringify({
				channel: 'internal',
				message: { type: 'adsUpdated', body: null },
			}));
			await service.pack();
			expect(adsRepository.find).toHaveBeenCalledTimes(2);
		} finally {
			service.dispose();
		}
	});
});

describe('UserEntityService getRelation / getRelations single-query consolidation', () => {
	test('issues a single parameterized SQL query and preserves target order', async () => {
		const query = vi.fn().mockResolvedValue([
			{
				id: 'u2',
				following: null,
				isFollowing: false,
				isFollowed: true,
				hasPendingFollowRequestFromYou: false,
				hasPendingFollowRequestToYou: false,
				isBlocking: false,
				isBlocked: false,
				isMuted: true,
				isRenoteMuted: false,
			},
			{
				id: 'u1',
				following: { id: 'f1', followerId: 'me', followeeId: 'u1', notify: 'normal', withReplies: true },
				isFollowing: true,
				isFollowed: false,
				hasPendingFollowRequestFromYou: false,
				hasPendingFollowRequestToYou: true,
				isBlocking: false,
				isBlocked: false,
				isMuted: false,
				isRenoteMuted: false,
			},
		]);

		const service = Object.assign(Object.create(UserEntityService.prototype), {
			followingsRepository: { manager: { query } },
		}) as UserEntityService;

		const map = await service.getRelations('me', ['u1', 'u2']);
		expect(query).toHaveBeenCalledTimes(1);
		expect(query.mock.calls[0][0]).toContain('CASE WHEN f."id" IS NULL THEN NULL ELSE row_to_json(f) END AS "following"');
		expect(query.mock.calls[0][0]).toContain('(f."id" IS NOT NULL) AS "isFollowing"');
		expect([...map.keys()]).toEqual(['u1', 'u2']);
		expect(map.get('u1')).toMatchObject({
			id: 'u1',
			isFollowing: true,
			isFollowed: false,
			hasPendingFollowRequestToYou: true,
		});
		expect(map.get('u2')).toMatchObject({
			id: 'u2',
			isFollowing: false,
			isFollowed: true,
			isMuted: true,
		});
	});
});

describe('FederationChart.tickMinor SQL optimization', () => {
	test('computes all 5 metrics in a single MATERIALIZED CTE query with expanded blocked patterns', async () => {
		const query = vi.fn().mockResolvedValue([{
			sub: 12,
			pub: 15,
			pubsub: 9,
			subActive: 10,
			pubActive: 11,
		}]);

		const chart = Object.assign(Object.create(FederationChart.prototype), {
			db: { query },
			meta: { blockedHosts: ['spam.example'] },
		}) as FederationChart;

		const result = await (chart as any).tickMinor();
		expect(query).toHaveBeenCalledTimes(1);
		const [sql, params] = query.mock.calls[0];
		expect(sql).toContain('raw_sub_hosts AS MATERIALIZED');
		expect(sql).toContain('raw_pub_hosts AS MATERIALIZED');
		expect(sql).toContain('SELECT DISTINCT "followeeHost"');
		expect(sql).toContain('SELECT DISTINCT "followerHost"');
		expect(params).toEqual([['spam.example', '%.spam.example']]);
		expect(result).toEqual({
			sub: 12,
			pub: 15,
			pubsub: 9,
			subActive: 10,
			pubActive: 11,
		});
	});
});

describe('Grouped chart index definition', () => {
	test('keeps uniqueness in constraints and only adds the reverse index for grouped charts', () => {
		const grouped = Chart.schemaToEntity('perUserNotes', { total: {} }, true);
		expect(grouped.hour.options.indices).toEqual([
			{ name: 'IDX___chart__per_user_notes_group_date', columns: ['group', 'date'] },
		]);
		expect(grouped.day.options.indices).toEqual([
			{ name: 'IDX___chart_day__per_user_notes_group_date', columns: ['group', 'date'] },
		]);

		const ungrouped = Chart.schemaToEntity('notes', { total: {} }, false);
		for (const span of ['hour', 'day'] as const) {
			expect(grouped[span].options.uniques).toEqual([{ columns: ['date', 'group'] }]);
			expect(ungrouped[span].options.uniques).toEqual([{ columns: ['date'] }]);
			expect(ungrouped[span].options.indices).toEqual([]);
		}
	});
});

describe('HTML preconnect links', () => {
	test('collects unique external mediaProxy and objectStorageBaseUrl origins and renders <link rel="preconnect">', async () => {
		const service = new HtmlTemplateService(
			{
				rootDir: '/tmp',
				url: 'https://misskey.example',
				version: '1.0.0',
				mediaProxy: 'https://proxy.example/proxy',
				frontendManifestExists: false,
				frontendEmbedManifestExists: false,
			} as any,
			{
				name: 'Test',
				iconUrl: null,
				app512IconUrl: null,
				themeColor: null,
				serverErrorImageUrl: null,
				infoImageUrl: null,
				notFoundImageUrl: null,
				federation: 'all',
				useObjectStorage: true,
				objectStorageBaseUrl: 'https://cdn.example/files',
			} as any,
			{
				packDetailed: vi.fn().mockResolvedValue({}),
			} as any,
		);

		const commonData = await service.getCommonData();
		expect(commonData.preconnectOrigins).toEqual([
			'https://proxy.example',
			'https://cdn.example',
		]);

		const html = String(BasePage({ ...commonData }));
		expect(html).toContain('<link rel="preconnect" href="https://proxy.example"/>');
		expect(html).toContain('<link rel="preconnect" href="https://cdn.example"/>');
	});
});
