/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setImmediate } from 'node:timers/promises';
import { afterAll, beforeAll, describe, test, expect, vi } from 'vitest';
import { UpdateQueryBuilder, UpdateResult } from 'typeorm';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';

import { CoreModule } from '@/core/CoreModule.js';
import { NoteCreateService } from '@/core/NoteCreateService.js';
import { GlobalModule } from '@/GlobalModule.js';
import Logger from '@/logger.js';
import { genAidx } from '@/misc/id/aidx.js';
import { allSettled } from '@/misc/promise-tracker.js';
import { secureRndstr } from '@/misc/secure-rndstr.js';
import { MiNote } from '@/models/Note.js';
import { IPoll } from '@/models/Poll.js';
import { MiDriveFile } from '@/models/DriveFile.js';

describe('NoteCreateService', () => {
	let app: TestingModule;
	let noteCreateService: NoteCreateService;

	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
		}).compile();
		noteCreateService = app.get<NoteCreateService>(NoteCreateService);
	});

	afterAll(async () => {
		await app.close();
	});

	describe('incNotesCountOfUser', () => {
		test('投稿処理を待たせず、DB 切断前の待機対象に加える', async () => {
			const update = Promise.withResolvers<UpdateResult>();
			const execute = vi.spyOn(UpdateQueryBuilder.prototype, 'execute').mockReturnValueOnce(update.promise);
			const done = vi.fn();
			expect(noteCreateService['incNotesCountOfUser']({ id: 'test' })).toBeUndefined();
			const drained = allSettled().then(done);
			try {
				await setImmediate();
				expect(execute).toHaveBeenCalledOnce();
				expect(done).not.toHaveBeenCalled();
			} finally {
				update.resolve(new UpdateResult());
				await drained;
			}
			expect(done).toHaveBeenCalledOnce();
		});

		test('同じユーザーの並行更新をそれぞれ一度だけ加算する', async () => {
			const users = noteCreateService['usersRepository'];
			const id = genAidx(Date.now());
			const username = secureRndstr(16);
			await users.insert({ id, username, usernameLower: username, notesCount: 5, updatedAt: null });
			try {
				noteCreateService['incNotesCountOfUser']({ id });
				noteCreateService['incNotesCountOfUser']({ id });
				await allSettled();
				expect(await users.findOneByOrFail({ id })).toMatchObject({ notesCount: 7, updatedAt: expect.any(Date) });
			} finally {
				await users.delete({ id });
			}
		});

		test('更新失敗時は再加算せず、SQL やパラメーターを含まない警告を残す', async () => {
			const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
			const execute = vi.spyOn(UpdateQueryBuilder.prototype, 'execute').mockRejectedValueOnce(new Error('Connection terminated'));
			noteCreateService['incNotesCountOfUser']({ id: 'test' });
			await allSettled();
			expect(execute).toHaveBeenCalledOnce();
			expect(warn.mock.calls).toEqual([['Failed to increment user notesCount']]);
		});
	});

	describe('is-renote', () => {
		const base: MiNote = {
			id: 'some-note-id',
			replyId: null,
			reply: null,
			renoteId: null,
			renote: null,
			threadId: null,
			text: null,
			name: null,
			cw: null,
			userId: 'some-user-id',
			user: null,
			localOnly: false,
			reactionAcceptance: null,
			renoteCount: 0,
			repliesCount: 0,
			clippedCount: 0,
			pageCount: 0,
			reactions: {},
			visibility: 'public',
			uri: null,
			url: null,
			updatedAt: null,
			updatedAtHistory: [],
			noteEditHistory: [],
			fileIds: [],
			attachedFileTypes: [],
			visibleUserIds: [],
			mentions: [],
			mentionedRemoteUsers: '',
			reactionAndUserPairCache: [],
			emojis: [],
			tags: [],
			hasPoll: false,
			channelId: null,
			channel: null,
			userHost: null,
			replyUserId: null,
			replyUserHost: null,
			renoteUserId: null,
			renoteUserHost: null,
			renoteChannelId: null,
		};

		const poll: IPoll = {
			choices: ['kinoko', 'takenoko'],
			multiple: false,
			expiresAt: null,
		};

		const file: MiDriveFile = {
			id: 'some-file-id',
			userId: null,
			user: null,
			userHost: null,
			md5: '',
			name: '',
			type: '',
			size: 0,
			comment: null,
			blurhash: null,
			properties: {},
			storedInternal: false,
			url: '',
			thumbnailUrl: null,
			webpublicUrl: null,
			webpublicType: null,
			accessKey: null,
			thumbnailAccessKey: null,
			webpublicAccessKey: null,
			uri: null,
			src: null,
			folderId: null,
			folder: null,
			isSensitive: false,
			maybeSensitive: false,
			maybePorn: false,
			isLink: false,
			requestHeaders: null,
			requestIp: null,
		};

		test('note without renote should not be Renote', () => {
			const note = { renote: null };
			expect(noteCreateService['isRenote'](note)).toBe(false);
		});

		test('note with renote should be Renote and not be Quote', () => {
			const note = { renote: base };
			expect(noteCreateService['isRenote'](note)).toBe(true);
			expect(noteCreateService['isQuote'](note)).toBe(false);
		});

		test('note with renote and text should be Quote', () => {
			const note = { renote: base, text: 'some-text' };
			expect(noteCreateService['isRenote'](note)).toBe(true);
			expect(noteCreateService['isQuote'](note)).toBe(true);
		});

		test('note with renote and cw should be Quote', () => {
			const note = { renote: base, cw: 'some-cw' };
			expect(noteCreateService['isRenote'](note)).toBe(true);
			expect(noteCreateService['isQuote'](note)).toBe(true);
		});

		test('note with renote and reply should be Quote', () => {
			const note = { renote: base, reply: { ...base, id: 'another-note-id' } };
			expect(noteCreateService['isRenote'](note)).toBe(true);
			expect(noteCreateService['isQuote'](note)).toBe(true);
		});

		test('note with renote and poll should be Quote', () => {
			const note = { renote: base, poll };
			expect(noteCreateService['isRenote'](note)).toBe(true);
			expect(noteCreateService['isQuote'](note)).toBe(true);
		});

		test('note with renote and non-empty files should be Quote', () => {
			const note = { renote: base, files: [file] };
			expect(noteCreateService['isRenote'](note)).toBe(true);
			expect(noteCreateService['isQuote'](note)).toBe(true);
		});
	});
});
