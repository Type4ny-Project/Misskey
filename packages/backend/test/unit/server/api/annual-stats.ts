/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { Redis } from 'ioredis';
import type { ChannelsRepository, MiChannel, MiNote, MiNoteReaction, NoteReactionsRepository, NotesRepository } from '@/models/_.js';
import type { MiLocalUser } from '@/models/User.js';
import { IdService } from '@/core/IdService.js';
import AnnualStats from '@/server/api/endpoints/i/annual-stats.js';
import type { SelectQueryBuilder } from 'typeorm';

afterEach(() => {
	vi.useRealTimers();
});

function queryBuilder<T extends MiChannel | MiNote | MiNoteReaction>() {
	const query = mock<SelectQueryBuilder<T>>();
	query.select.mockReturnThis();
	query.addSelect.mockReturnThis();
	query.where.mockReturnThis();
	query.andWhere.mockReturnThis();
	query.groupBy.mockReturnThis();
	query.orderBy.mockReturnThis();
	query.addOrderBy.mockReturnThis();
	query.limit.mockReturnThis();
	query.getRawMany.mockResolvedValue([]);
	return query;
}

function setup(createdAt: Date) {
	const redis = mock<Redis>();
	const ids = new IdService(mock({ id: 'aidx' }));
	const me = mock<MiLocalUser>({ id: 'user' });
	vi.spyOn(ids, 'parse').mockReturnValue({ date: createdAt });
	const channels = queryBuilder<MiChannel>();
	const notes = queryBuilder<MiNote>();
	const reactions = queryBuilder<MiNoteReaction>();
	const repo = mock<NotesRepository>({ createQueryBuilder: () => notes });
	repo.query.mockResolvedValue([]);
	const endpoint = new AnnualStats(repo,
		mock<NoteReactionsRepository>({ createQueryBuilder: () => reactions }),
		mock<ChannelsRepository>({ createQueryBuilder: () => channels }), redis, ids, mock());
	return { redis, notes, channels, load: (year?: number) => endpoint.exec(year == null ? {} : { year }, me, null) };
}

test.each([
	[new Date(2027, 0, 1), new Date(2025, 11, 31, 23, 59), 2026, 2025],
	[new Date(2027, 0, 31), new Date(2027, 0, 1), 2027, 2027],
	[new Date(2027, 1, 1), new Date(1999, 11, 31), 2027, 2000],
])('サーバー日付 %s と登録日 %s から既定年と下限を決める', async (now, created, year, minYear) => {
	vi.useFakeTimers({ now, toFake: ['Date'] });
	const { redis, load } = setup(created);
	redis.get.mockResolvedValue(JSON.stringify({ year }));
	expect(await load()).toMatchObject({ year, currentYear: 2027, minYear });
	expect(redis.get).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`:user:${year}$`)));
});

test('年越し後も過去年のキャッシュから今年や下限を取得しない', async () => {
	vi.useFakeTimers({ now: new Date(2026, 11, 31, 23, 59), toFake: ['Date'] });
	const { redis, load } = setup(new Date(2024, 0, 1));
	redis.get.mockResolvedValue(JSON.stringify({ year: 2025 }));
	expect(await load(2025)).toMatchObject({ currentYear: 2026, minYear: 2024 });
	vi.setSystemTime(new Date(2027, 0, 1));
	expect(await load(2025)).toMatchObject({ currentYear: 2027, minYear: 2024 });
	expect(redis.get).toHaveBeenCalledOnce();
});

test('同じ年の集計を共有し、失敗後はやり直せる。年範囲は保存しない', async () => {
	vi.useFakeTimers({ now: new Date(2027, 0, 1), toFake: ['Date'] });
	const { redis, load, notes } = setup(new Date(2025, 0, 1));
	redis.get.mockResolvedValue(null);
	notes.getRawMany.mockRejectedValueOnce(new Error('failed'));
	const failed = await Promise.allSettled([load(), load(2026)]);
	expect(failed.map(r => r.status)).toEqual(['rejected', 'rejected']);
	expect(notes.getRawMany).toHaveBeenCalledOnce();
	const results = await Promise.all([load(), load(2026)]);
	expect(notes.getRawMany).toHaveBeenCalledTimes(2);
	expect(results[0]).toMatchObject({ year: 2026, minYear: 2025, currentYear: 2027 });
	expect(results[1]).toEqual(results[0]);
	const cached = JSON.parse(String(redis.set.mock.calls[0][1]));
	expect(cached.year).toBe(2026);
	expect(cached).not.toHaveProperty('currentYear');
	expect(cached).not.toHaveProperty('minYear');
});

test('集計中に最多のチャンネルが削除されていれば次点を取得する', async () => {
	vi.useFakeTimers({ now: new Date(2027, 0, 1), toFake: ['Date'] });
	const { channels, notes, load } = setup(new Date(2025, 0, 1));
	notes.getRawMany.mockResolvedValue(['a', 'a', 'b'].map((channelId, id) => ({ channelId, id: String(id) })));
	channels.getOne.mockResolvedValueOnce(null).mockResolvedValueOnce(mock({ id: 'b', name: 'remaining' }));
	expect((await load()).topPostedChannel).toEqual({ id: 'b', name: 'remaining', notesCount: 1 });
	expect(channels.where.mock.calls.map(call => call[1])).toEqual([{ ids: ['a'] }, { ids: ['b'] }]);
});
