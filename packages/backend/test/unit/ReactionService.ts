/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'assert';
import { beforeAll, describe, test, vi } from 'vitest';
import { Test } from '@nestjs/testing';

import { CoreModule } from '@/core/CoreModule.js';
import { ReactionService } from '@/core/ReactionService.js';
import { GlobalModule } from '@/GlobalModule.js';

describe('ReactionService', () => {
	let reactionService: ReactionService;

	beforeAll(async () => {
		const app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
		}).compile();
		reactionService = app.get<ReactionService>(ReactionService);
	});

	describe('normalize', () => {
		test('絵文字リアクションはそのまま', () => {
			assert.strictEqual(reactionService.normalize('👍'), '👍');
			assert.strictEqual(reactionService.normalize('🍅'), '🍅');
		});

		test('既存のリアクションは絵文字化する pudding', () => {
			assert.strictEqual(reactionService.normalize('pudding'), '🍮');
		});

		test('既存のリアクションは絵文字化する like', () => {
			assert.strictEqual(reactionService.normalize('like'), '👍');
		});

		test('既存のリアクションは絵文字化する love', () => {
			assert.strictEqual(reactionService.normalize('love'), '❤');
		});

		test('既存のリアクションは絵文字化する laugh', () => {
			assert.strictEqual(reactionService.normalize('laugh'), '😆');
		});

		test('既存のリアクションは絵文字化する hmm', () => {
			assert.strictEqual(reactionService.normalize('hmm'), '🤔');
		});

		test('既存のリアクションは絵文字化する surprise', () => {
			assert.strictEqual(reactionService.normalize('surprise'), '😮');
		});

		test('既存のリアクションは絵文字化する congrats', () => {
			assert.strictEqual(reactionService.normalize('congrats'), '🎉');
		});

		test('既存のリアクションは絵文字化する angry', () => {
			assert.strictEqual(reactionService.normalize('angry'), '💢');
		});

		test('既存のリアクションは絵文字化する confused', () => {
			assert.strictEqual(reactionService.normalize('confused'), '😥');
		});

		test('既存のリアクションは絵文字化する rip', () => {
			assert.strictEqual(reactionService.normalize('rip'), '😇');
		});

		test('既存のリアクションは絵文字化する star', () => {
			assert.strictEqual(reactionService.normalize('star'), '⭐');
		});

		test('異体字セレクタ除去', () => {
			assert.strictEqual(reactionService.normalize('㊗️'), '㊗');
		});

		test('異体字セレクタ除去 必要なし', () => {
			assert.strictEqual(reactionService.normalize('㊗'), '㊗');
		});

		test('fallback - null', () => {
			assert.strictEqual(reactionService.normalize(null), '❤');
		});

		test('fallback - empty', () => {
			assert.strictEqual(reactionService.normalize(''), '❤');
		});

		test('fallback - unknown', () => {
			assert.strictEqual(reactionService.normalize('unknown'), '❤');
		});
	});

	describe('toDbReaction', () => {
		test('ローカルカスタム絵文字の @. を DB 形式に戻す', () => {
			assert.strictEqual(reactionService.toDbReaction(':custom_emoji@.:'), ':custom_emoji:');
		});

		test('リモートカスタム絵文字はそのまま保持する', () => {
			assert.strictEqual(reactionService.toDbReaction(':custom_emoji@example.com:'), ':custom_emoji@example.com:');
		});

		test('Unicode 絵文字はそのまま保持する', () => {
			assert.strictEqual(reactionService.toDbReaction('👍'), '👍');
		});
	});

	describe('convertLegacyReactions', () => {
		test('空の入力に対しては何もしない', () => {
			const input = {};
			assert.deepStrictEqual(reactionService.convertLegacyReactions(input), input);
		});

		test('Unicode絵文字リアクションを変換してしまわない', () => {
			const input = { '👍': 1, '🍮': 2 };
			assert.deepStrictEqual(reactionService.convertLegacyReactions(input), input);
		});

		test('カスタム絵文字リアクションを変換してしまわない', () => {
			const input = { ':like@.:': 1, ':pudding@example.tld:': 2 };
			assert.deepStrictEqual(reactionService.convertLegacyReactions(input), input);
		});

		test('文字列によるレガシーなリアクションを変換する', () => {
			const input = { 'like': 1, 'pudding': 2 };
			const output = { '👍': 1, '🍮': 2 };
			assert.deepStrictEqual(reactionService.convertLegacyReactions(input), output);
		});

		test('host部分が省略されたレガシーなカスタム絵文字リアクションを変換する', () => {
			const input = { ':custom_emoji:': 1 };
			const output = { ':custom_emoji@.:': 1 };
			assert.deepStrictEqual(reactionService.convertLegacyReactions(input), output);
		});

		test('「0個のリアクション」情報を削除する', () => {
			const input = { 'angry': 0 };
			const output = {};
			assert.deepStrictEqual(reactionService.convertLegacyReactions(input), output);
		});

		test('host部分の有無によりデコードすると同じ表記になるカスタム絵文字リアクションの個数情報を正しく足し合わせる', () => {
			const input = { ':custom_emoji:': 1, ':custom_emoji@.:': 2 };
			const output = { ':custom_emoji@.:': 3 };
			assert.deepStrictEqual(reactionService.convertLegacyReactions(input), output);
		});
	});

	describe('create', () => {
		test.each([
			{ existing: ['👍'], limit: 3 },
			{ existing: [], limit: 0 },
		])('重複時や上限0では挿入しない（$existing, 上限 $limit）', async ({ existing, limit }) => {
			const find = vi.fn().mockResolvedValue(existing.map(reaction => ({ reaction })));
			const insert = vi.fn();
			const service: ReactionService = Object.assign(Object.create(ReactionService.prototype), {
				noteEntityService: { isVisibleForMe: () => true },
				idService: { gen: () => 'reaction-id' },
				noteReactionsRepository: { find, insert },
				roleService: { getUserPolicies: () => ({ reactionLimit: limit }) },
			});
			await assert.rejects(service.create(
				{ id: 'user', host: null, isBot: false },
				{ id: 'note', userId: 'user', renoteId: null } as never,
				'like',
			), { id: '51c42bb4-931a-456b-bff7-e5a8a70dd298' });
			assert.strictEqual(find.mock.calls.length, 1);
			assert.strictEqual(insert.mock.calls.length, 0);
		});

		test('上限到達時は古いリアクションを削除して新しいリアクションに置き換える', async () => {
			const inserted: Array<{ reaction: string }> = [];
			const deleteReaction = vi.fn().mockResolvedValue(undefined);
			const service: ReactionService = Object.assign(Object.create(ReactionService.prototype, {
				delete: { value: deleteReaction },
			}), {
				meta: { enableReactionsBuffering: false, enableChartsForRemoteUser: false, mediaSilencedHosts: [] },
				noteEntityService: { isVisibleForMe: () => true },
				federatedInstanceService: { fetch: vi.fn().mockResolvedValue(null) },
				idService: { gen: () => 'reaction-id', parse: () => ({ date: new Date() }) },
				noteReactionsRepository: {
					find: vi.fn().mockResolvedValue([{ id: 'a', reaction: '🍅' }, { id: 'b', reaction: '🍮' }]),
					insert: vi.fn(async (record: { reaction: string }) => { inserted.push(record); }),
				},
				roleService: { getUserPolicies: () => ({ reactionLimit: 2 }) },
				notesRepository: {
					createQueryBuilder: () => ({
						update: () => ({
							set: () => ({
								where: () => ({
									setParameters: () => ({
										execute: vi.fn().mockResolvedValue(undefined),
									}),
								}),
							}),
						}),
					}),
				},
				featuredService: { updateInChannelNotesRanking: vi.fn(), updateGlobalNotesRanking: vi.fn(), updatePerUserNotesRanking: vi.fn() },
				perUserReactionsChart: { update: vi.fn() },
				customEmojiService: { localEmojisCache: { fetch: vi.fn().mockResolvedValue(new Map()) } },
				emojisRepository: { findOne: vi.fn() },
				globalEventService: { publishNoteStream: vi.fn() },
				notificationService: { createNotification: vi.fn() },
				userEntityService: { isLocalUser: () => false },
			});
			const user = { id: 'user', host: null, isBot: false };
			const note = {
				id: 'note',
				userId: 'user',
				userHost: null,
				renoteId: null,
				renote: null,
				renoteUserHost: null,
				reactionAcceptance: null,
				reactionAndUserPairCache: [],
				localOnly: false,
				visibility: 'public',
				replyId: null,
				channelId: null,
				visibleUserIds: [],
			} as never;

			await service.create(user, note, '👍');

			assert.strictEqual(deleteReaction.mock.calls.length, 1);
			assert.strictEqual(deleteReaction.mock.calls[0][2], '🍅');
			assert.strictEqual(inserted.length, 1);
			assert.strictEqual(inserted[0].reaction, '👍');
		});

		test('ローカル限定カスタム絵文字はリモートノートへのリアクションではハートにフォールバックする', async () => {
			const inserted: Array<{ reaction: string }> = [];
			const service = new ReactionService(
				{ enableReactionsBuffering: false, enableChartsForRemoteUser: false, mediaSilencedHosts: [] } as never,
				{ findOneBy: vi.fn().mockResolvedValue({ id: 'remote-user', host: 'remote.example' }) } as never,
				{
					createQueryBuilder: () => ({
						update: () => ({
							set: () => ({
								where: () => ({
									setParameters: () => ({
										execute: vi.fn().mockResolvedValue(undefined),
									}),
								}),
							}),
						}),
					}),
				} as never,
				{
					find: vi.fn().mockResolvedValue([]),
					insert: vi.fn(async (record: { reaction: string }) => {
						inserted.push(record);
					}),
				} as never,
				{ findOne: vi.fn() } as never,
				{ toPunyNullable: (host: string | null) => host, isMediaSilencedHost: () => false } as never,
				{
					localEmojisCache: {
						fetch: vi.fn().mockResolvedValue(new Map([['localonly', {
							name: 'localonly',
							host: null,
							localOnly: true,
							isSensitive: false,
							roleIdsThatCanBeUsedThisEmojiAsReaction: [],
						}]])),
					},
				} as never,
				{ getUserRoles: vi.fn(), getUserPolicies: vi.fn().mockResolvedValue({ reactionLimit: 3 }) } as never,
				{ isLocalUser: (user: { host: string | null }) => user.host == null } as never,
				{ isVisibleForMe: vi.fn().mockResolvedValue(true) } as never,
				{ checkBlocked: vi.fn().mockResolvedValue(false) } as never,
				{ create: vi.fn(), delete: vi.fn() } as never,
				{ gen: vi.fn(() => 'reaction-id'), parse: vi.fn(() => ({ date: new Date() })) } as never,
				{ updateInChannelNotesRanking: vi.fn(), updateGlobalNotesRanking: vi.fn(), updatePerUserNotesRanking: vi.fn() } as never,
				{ publishNoteStream: vi.fn() } as never,
				{
					addContext: (content: unknown) => content,
					renderLike: vi.fn().mockResolvedValue({}),
				} as never,
				{
					createDeliverManager: vi.fn(() => ({
						addDirectRecipe: vi.fn(),
						addFollowersRecipe: vi.fn(),
						execute: vi.fn().mockResolvedValue(undefined),
					})),
				} as never,
				{ createNotification: vi.fn() } as never,
				{ update: vi.fn() } as never,
				{ fetch: vi.fn().mockResolvedValue(null) } as never,
				{ fetchInstanceMetadata: vi.fn() } as never,
			);

			await service.create(
				{ id: 'local-user', host: null, isBot: false },
				{
					id: 'remote-note',
					userId: 'remote-user',
					userHost: 'remote.example',
					renoteId: null,
					renote: null,
					renoteUserHost: null,
					reactionAcceptance: null,
					reactionAndUserPairCache: [],
					localOnly: false,
					visibility: 'public',
					replyId: null,
					channelId: null,
					visibleUserIds: [],
				} as never,
				':localonly:',
			);

			assert.strictEqual(inserted[0].reaction, '❤');
		});

		test('未対応と分かっているリモートサーバーへのリアクションは Like (❤) にフォールバックする', async () => {
			const inserted: Array<{ reaction: string }> = [];
			const renderLike = vi.fn().mockResolvedValue({});
			const service: ReactionService = Object.assign(Object.create(ReactionService.prototype), {
				meta: { enableReactionsBuffering: false, enableChartsForRemoteUser: false, mediaSilencedHosts: [] },
				noteEntityService: { isVisibleForMe: vi.fn().mockResolvedValue(true) },
				userBlockingService: { checkBlocked: vi.fn().mockResolvedValue(false) },
				federatedInstanceService: {
					fetch: vi.fn().mockResolvedValue({ softwareName: 'mastodon', maxReactionsPerAccount: null, supportsEmojiReactions: null }),
				},
				idService: { gen: vi.fn(() => 'reaction-id'), parse: vi.fn(() => ({ date: new Date() })) },
				noteReactionsRepository: {
					find: vi.fn().mockResolvedValue([]),
					insert: vi.fn(async (record: { reaction: string }) => { inserted.push(record); }),
				},
				roleService: { getUserPolicies: vi.fn().mockResolvedValue({ reactionLimit: 3 }) },
				notesRepository: {
					createQueryBuilder: () => ({
						update: () => ({
							set: () => ({
								where: () => ({
									setParameters: () => ({
										execute: vi.fn().mockResolvedValue(undefined),
									}),
								}),
							}),
						}),
					}),
				},
				featuredService: { updateInChannelNotesRanking: vi.fn(), updateGlobalNotesRanking: vi.fn(), updatePerUserNotesRanking: vi.fn() },
				perUserReactionsChart: { update: vi.fn() },
				customEmojiService: { localEmojisCache: { fetch: vi.fn().mockResolvedValue(new Map()) } },
				emojisRepository: { findOne: vi.fn() },
				globalEventService: { publishNoteStream: vi.fn() },
				notificationService: { createNotification: vi.fn() },
				userEntityService: { isLocalUser: () => true },
				apRendererService: { addContext: (content: unknown) => content, renderLike },
				apDeliverManagerService: {
					createDeliverManager: () => ({
						addDirectRecipe: vi.fn(),
						addFollowersRecipe: vi.fn(),
						execute: vi.fn().mockResolvedValue(undefined),
					}),
				},
				usersRepository: { findOneBy: vi.fn().mockResolvedValue({ id: 'remote-user' }) },
			});

			await service.create(
				{ id: 'local-user', host: null, isBot: false },
				{
					id: 'remote-note',
					userId: 'remote-user',
					userHost: 'mastodon.example',
					renoteId: null,
					renote: null,
					renoteUserHost: null,
					reactionAcceptance: null,
					reactionAndUserPairCache: [],
					localOnly: false,
					visibility: 'public',
					replyId: null,
					channelId: null,
					visibleUserIds: [],
				} as never,
				'👍',
			);

			assert.strictEqual(inserted[0].reaction, '\u2764');
			assert.strictEqual(renderLike.mock.calls[0][0].reaction, '\u2764');
		});
	});
});
