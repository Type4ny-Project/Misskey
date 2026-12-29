/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import type { MisskeyEntity } from '@/utility/paginator.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { Paginator } from '@/utility/paginator.js';
import { MAX_HISTORY_ITEMS, TimelineHistoryStore } from '@/utility/timeline-history.js';

vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));

const api = vi.mocked(misskeyApi);
const createdAt = '2026-01-01T00:00:00Z';
const id = (n: number) => String(n).padStart(4, '0');

/** from から to まで (新しい順) */
function range(from: number, to: number): MisskeyEntity[] {
	return Array.from({ length: from - to + 1 }, (_, i) => ({ id: id(from - i), createdAt }));
}

const ids = (items: readonly { id: string }[]) => items.map(x => x.id);
const rangeIds = (from: number, to: number) => ids(range(from, to));

async function setup(count = 100) {
	api.mockResolvedValueOnce(range(count, 1));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	const history = paginator.enableTimelineHistory();
	await paginator.init();
	const all = () => [...ids(history.newer.value), ...ids(paginator.items.value), ...ids(history.older.value)];
	return { paginator, history, all };
}

function jumpOptions(beforeApply = () => true) {
	return { signal: new AbortController().signal, beforeApply };
}

function note(n: number) {
	return range(n, n)[0] as Parameters<Paginator<'notes/search-by-tag'>['prepend']>[0];
}

afterEach(() => {
	api.mockReset();
});

describe('TimelineHistory', () => {
	test('keeps only lightweight entries for trimmed notes', async () => {
		const { paginator, history, all } = await setup();
		Object.assign(paginator.items.value[1], { text: 'body', _shouldInsertAd_: true });

		paginator.trimNewer(10);
		paginator.trimOlder(20);
		paginator.trimNewer(5);
		paginator.trimOlder(5);

		expect(ids(history.newer.value)).toEqual(rangeIds(100, 86));
		expect(ids(history.older.value)).toEqual(rangeIds(25, 1));
		expect(all()).toEqual(rangeIds(100, 1));
		expect(history.newer.value[1]).toStrictEqual({ id: '0099', createdAt, _shouldInsertAd_: true, placeholder: true });
	});

	test('stays empty unless enabled', async () => {
		api.mockResolvedValueOnce(range(10, 1));
		const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
		await paginator.init();
		paginator.trimNewer(3);

		const history = paginator.enableTimelineHistory();
		expect(history.newer.value).toEqual([]);
		await expect(paginator.fetchHistoryAt('0010', jumpOptions())).resolves.toBe('stale');
		expect(api).toHaveBeenCalledTimes(1);
	});

	test('caps each side on the far end', () => {
		const store = new TimelineHistoryStore();
		store.addNewer(range(MAX_HISTORY_ITEMS + 2, 1));
		store.addOlder(range(MAX_HISTORY_ITEMS + 2, 1));

		expect(store.newer.value).toHaveLength(MAX_HISTORY_ITEMS);
		expect(store.newer.value.at(-1)?.id).toBe(id(1));
		expect(store.older.value).toHaveLength(MAX_HISTORY_ITEMS);
		expect(store.older.value[0].id).toBe(id(MAX_HISTORY_ITEMS + 2));
	});

	test('allows fetching older only when trimming actually exceeds the cap', async () => {
		const { paginator, history } = await setup(MAX_HISTORY_ITEMS + 2);
		paginator.canFetchOlder.value = false;

		paginator.trimOlder(MAX_HISTORY_ITEMS);
		expect(history.older.value).toHaveLength(MAX_HISTORY_ITEMS);
		expect(paginator.canFetchOlder.value).toBe(false);

		paginator.trimOlder(1);
		expect(history.older.value).toHaveLength(MAX_HISTORY_ITEMS);
		expect(paginator.canFetchOlder.value).toBe(true);
	});

	test.each([
		[MAX_HISTORY_ITEMS + 30, false],
		[MAX_HISTORY_ITEMS + 31, true],
	])('allows fetching older after a jump over %i notes only when the cap is exceeded: %s', async (count, expected) => {
		const { paginator, history } = await setup(count);
		paginator.trimNewer(count - 300);
		paginator.canFetchOlder.value = false;

		api.mockResolvedValueOnce(range(count, count - 29).reverse());
		await expect(paginator.fetchHistoryAt(id(count), jumpOptions())).resolves.toBe('ok');

		expect(history.older.value).toHaveLength(MAX_HISTORY_ITEMS);
		expect(paginator.canFetchOlder.value).toBe(expected);
	});

	test('trim keeps the original behaviour without history', async () => {
		api.mockResolvedValueOnce(range(100, 1));
		const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
		await paginator.init();
		paginator.trimOlder(10);
		paginator.canFetchOlder.value = false;

		paginator.trim();

		expect(paginator.items.value).toHaveLength(30);
		expect(paginator.canFetchOlder.value).toBe(true);
	});

	test('adjacent fetches drop the covered range, including deleted notes, and restore ads', async () => {
		const { paginator, history, all } = await setup();
		Object.assign(paginator.items.value[0], { _shouldInsertAd_: true });
		paginator.trimNewer(40);
		paginator.trimOlder(40);

		// 0061 と 0040 は削除済み
		api.mockResolvedValueOnce(range(90, 62).reverse());
		await paginator.fetchNewerHistory();
		expect(ids(history.newer.value)).toEqual(rangeIds(100, 91));
		expect(ids(paginator.items.value)).toEqual([...rangeIds(90, 62), ...rangeIds(60, 41)]);

		api.mockResolvedValueOnce(range(39, 11));
		await paginator.fetchOlder();
		expect(ids(history.older.value)).toEqual(rangeIds(10, 1));
		expect(all()).not.toContain('0040');

		api.mockResolvedValueOnce(range(100, 91).reverse());
		await paginator.fetchNewerHistory();
		expect(history.newer.value).toEqual([]);
		expect(paginator.items.value[0]._shouldInsertAd_).toBe(true);
	});

	test('empty adjacent responses clear the corresponding side', async () => {
		const { paginator, history } = await setup();
		paginator.trimNewer(10);
		paginator.trimOlder(10);

		api.mockResolvedValueOnce([]);
		await paginator.fetchOlder();
		expect(history.older.value).toEqual([]);

		api.mockResolvedValueOnce([]).mockResolvedValueOnce(range(90, 90));
		await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
		expect(history.newer.value).toEqual([]);
	});

	test('new notes at the top keep the read range after paging back', async () => {
		const { paginator, history, all } = await setup(15);
		api.mockResolvedValueOnce(Array.from({ length: 30 }, (_, i) => ({ id: `/${99 - i}`, createdAt })));
		await paginator.fetchOlder();

		paginator.prepend(note(101));

		expect(paginator.items.value).toHaveLength(30);
		expect(history.older.value).toHaveLength(16);
		expect(all()).toHaveLength(46);
	});

	test('staying at the top never grows the history', async () => {
		const { paginator, history } = await setup(15);

		for (let n = 16; n <= 60; n++) paginator.prepend(note(n));
		api.mockResolvedValueOnce(range(100, 61));
		await paginator.fetchNewer();
		paginator.prepend(note(101));
		for (let n = 102; n <= 140; n++) paginator.enqueue(note(n));
		paginator.releaseQueue();

		expect(paginator.items.value).toHaveLength(30);
		expect(history.older.value).toEqual([]);
		expect(history.newer.value).toEqual([]);
	});

	test.each([true, false])('keeps canFetchOlder %s while cutting and walking the history', async (canFetchOlder) => {
		const { paginator, history, all } = await setup();
		if (!canFetchOlder) {
			api.mockResolvedValueOnce([]);
			await paginator.fetchOlder();
		}

		paginator.trimOlder(40);
		expect(paginator.canFetchOlder.value).toBe(canFetchOlder);

		// 残り 40 件は 30 件、10 件の順で読み、それより先へは進まない
		api.mockResolvedValueOnce(range(40, 11));
		await paginator.fetchOlder();
		expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ untilId: '0041', limit: 30 }));
		expect(paginator.canFetchOlder.value).toBe(canFetchOlder);
		api.mockResolvedValueOnce(range(10, 1));
		await paginator.fetchOlder();
		expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ untilId: '0011', limit: 10 }));
		expect(paginator.canFetchOlder.value).toBe(canFetchOlder);
		expect(history.older.value).toEqual([]);
		expect(all()).toEqual(rangeIds(100, 1));

		paginator.prepend(note(101));
		expect(paginator.canFetchOlder.value).toBe(canFetchOlder);
		expect(all()).toEqual(rangeIds(101, 1));

		api.mockResolvedValueOnce(range(30, 1));
		await expect(paginator.fetchHistoryAt('0001', jumpOptions())).resolves.toBe('ok');
		expect(paginator.canFetchOlder.value).toBe(canFetchOlder);
		expect(all()).toEqual(rangeIds(101, 1));
	});

	test.each([
		['offsetMode', { offsetMode: true }],
		['noPaging', { noPaging: true }],
		['oldest order', { order: 'oldest' }],
	] as const)('never records history with %s, even after paging back', async (_, options) => {
		api.mockResolvedValueOnce(range(100, 86));
		const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' }, ...options });
		const history = paginator.enableTimelineHistory();
		await paginator.init();
		api.mockResolvedValueOnce(range(85, 56));
		await paginator.fetchOlder();
		paginator.trimNewer(1);
		paginator.trimOlder(1);

		paginator.trim();

		expect(history.newer.value).toEqual([]);
		expect(history.older.value).toEqual([]);
	});

	test('does not look up the oldest id in fetchOlder while the history is empty', async () => {
		const { paginator, history } = await setup(15);
		const prune = vi.spyOn(history as TimelineHistoryStore, 'pruneOlder');

		api.mockResolvedValueOnce(range(200, 190));
		await paginator.fetchOlder();

		expect(prune).not.toHaveBeenCalled();
	});

	test('removeItem and reload also clear history entries', async () => {
		const { paginator, history, all } = await setup();
		paginator.trimNewer(10);
		paginator.trimOlder(10);

		paginator.removeItem('0100');
		paginator.removeItem('0001');
		expect(all()).toEqual(rangeIds(99, 2));

		api.mockResolvedValueOnce(range(101, 90));
		await paginator.reload();
		expect(history.newer.value).toEqual([]);
		expect(history.older.value).toEqual([]);
	});

	test('refreshNewest clears history only when applied', async () => {
		const { paginator, history } = await setup();
		paginator.trimNewer(10);

		api.mockResolvedValueOnce(range(101, 90));
		await paginator.refreshNewest({ beforeApply: async () => false });
		expect(history.newer.value).toHaveLength(10);

		api.mockResolvedValueOnce(range(101, 90));
		await expect(paginator.refreshNewest({ beforeApply: async () => true })).resolves.toBe('ok');
		expect(history.newer.value).toEqual([]);
	});
});

describe('fetchHistoryAt', () => {
	test.each(['newer', 'older'] as const)('replaces the window around an id in the %s history with one request', async (side) => {
		const { paginator, history, all } = await setup(200);
		if (side === 'newer') paginator.trimNewer(150);
		else paginator.trimOlder(150);
		const target = side === 'newer' ? 150 : 60;
		const options = jumpOptions(vi.fn(() => true));

		// 対象より新しい側に 14 件を含める
		api.mockResolvedValueOnce(range(target + 14, target - 15));
		await expect(paginator.fetchHistoryAt(id(target), options)).resolves.toBe('ok');

		expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', { tag: 'test', limit: 30, untilId: id(target + 15) }, undefined, options.signal);
		expect(api).toHaveBeenCalledTimes(2);
		expect(options.beforeApply).toHaveBeenCalledOnce();
		expect(ids(paginator.items.value)).toEqual(rangeIds(target + 14, target - 15));
		expect(ids(history.newer.value)).toEqual(rangeIds(200, target + 15));
		expect(all()).toEqual(rangeIds(200, 1));
		expect(paginator.hasNewerHistory.value).toBe(true);
		expect(paginator.canFetchOlder.value).toBe(true);

		// 差し替え後の隣接取得は新しい境界から続く
		api.mockResolvedValueOnce(range(target + 44, target + 15).reverse());
		await paginator.fetchNewerHistory();
		expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ sinceId: id(target + 14) }));
	});

	test('jumps to the top with sinceId and queues notes newer than the cut target', async () => {
		const { paginator, history, all } = await setup();
		paginator.trimNewer(80);
		paginator.enqueue(note(101));

		// 0099 は削除済み
		api.mockResolvedValueOnce([...range(100, 100), ...range(98, 71), ...range(101, 101)].reverse());
		await expect(paginator.fetchHistoryAt('0100', jumpOptions())).resolves.toBe('ok');

		expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', { tag: 'test', limit: 30, sinceId: '0070' }, undefined, expect.anything());
		expect(paginator.items.value[0].id).toBe('0100');
		expect(history.newer.value).toEqual([]);
		expect(all()).toEqual(['0100', ...rangeIds(98, 1)]);
		expect(paginator.hasNewerHistory.value).toBe(false);
		expect(paginator.queuedAheadItemsCount.value).toBe(1);
	});

	test('clamps a jump near the end to the last page that was read', async () => {
		const { paginator, history, all } = await setup();
		paginator.trimOlder(80);

		api.mockResolvedValueOnce(range(30, 1));
		await expect(paginator.fetchHistoryAt('0001', jumpOptions())).resolves.toBe('ok');

		expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ untilId: '0031', limit: 30 }), undefined, expect.anything());
		expect(history.older.value).toEqual([]);
		expect(all()).toEqual(rangeIds(100, 1));
	});

	test('does not request an id that is already in the window', async () => {
		const { paginator } = await setup();
		paginator.trimOlder(80);

		await expect(paginator.fetchHistoryAt('0090', jumpOptions())).resolves.toBe('stale');
		expect(api).toHaveBeenCalledTimes(1);
	});

	test('fails without changes when the response stays above the id, and can be retried', async () => {
		const { paginator, all } = await setup();
		paginator.trimOlder(80);
		const before = paginator.items.value;
		// 0046 と 0040 の間に後から大量に追加された場合
		const above = Array.from({ length: 30 }, (_, i) => ({ id: `0045${99 - i}`, createdAt }));

		api.mockResolvedValueOnce(above);
		await expect(paginator.fetchHistoryAt('0040', jumpOptions())).resolves.toBe('failed');
		expect(paginator.items.value).toBe(before);
		expect(all()).toEqual(rangeIds(100, 1));

		api.mockResolvedValueOnce(range(54, 25));
		await expect(paginator.fetchHistoryAt('0040', jumpOptions())).resolves.toBe('ok');
	});

	test('drops a deleted range between the boundary and the response', async () => {
		const { paginator, history, all } = await setup();
		paginator.trimOlder(80);

		api.mockResolvedValueOnce(range(20, 1));
		await expect(paginator.fetchHistoryAt('0040', jumpOptions())).resolves.toBe('ok');

		expect(ids(history.newer.value)).toEqual(rangeIds(100, 55));
		expect(all()).toEqual([...rangeIds(100, 55), ...rangeIds(20, 1)]);
		await expect(paginator.fetchHistoryAt('0040', jumpOptions())).resolves.toBe('stale');
	});

	test('drops deleted notes above a short top response', async () => {
		const { paginator, history } = await setup();
		paginator.trimNewer(80);

		api.mockResolvedValueOnce(range(80, 71).reverse());
		await expect(paginator.fetchHistoryAt('0100', jumpOptions())).resolves.toBe('ok');

		expect(history.newer.value).toEqual([]);
		expect(paginator.items.value[0].id).toBe('0080');
	});

	test('fails when a full top page does not reach the id', async () => {
		const { paginator, all } = await setup();
		paginator.trimNewer(80);
		// 境界のすぐ上に後から追加され、1 ページでは対象に届かない場合
		const inserted = Array.from({ length: 26 }, (_, i) => ({ id: `0070${i + 10}`, createdAt }));

		api.mockResolvedValueOnce([...range(74, 71).reverse(), ...inserted]);
		await expect(paginator.fetchHistoryAt('0100', jumpOptions())).resolves.toBe('failed');
		expect(all()).toEqual(rangeIds(100, 1));
	});

	test('rejects a top response that does not reach the boundary', async () => {
		const { paginator, all } = await setup();
		paginator.trimNewer(80);
		const before = ids(paginator.items.value);

		api.mockResolvedValueOnce(range(100, 80));
		await expect(paginator.fetchHistoryAt('0100', jumpOptions())).resolves.toBe('failed');
		expect(ids(paginator.items.value)).toEqual(before);
		expect(all()).toEqual(rangeIds(100, 1));
	});

	test.each([
		['empty', []],
		['out of range', range(100, 90)],
	])('keeps the window on an %s response', async (_, response) => {
		const { paginator } = await setup();
		paginator.trimOlder(80);
		const before = paginator.items.value;
		const beforeApply = vi.fn(() => true);

		api.mockResolvedValueOnce(response);
		await expect(paginator.fetchHistoryAt('0040', jumpOptions(beforeApply))).resolves.toBe('failed');
		api.mockRejectedValueOnce(new Error('network'));
		await expect(paginator.fetchHistoryAt('0040', jumpOptions(beforeApply))).resolves.toBe('failed');

		expect(paginator.items.value).toBe(before);
		expect(beforeApply).not.toHaveBeenCalled();
		expect(api).toHaveBeenCalledTimes(3);
	});

	test('returns cancelled when refused or aborted', async () => {
		const { paginator } = await setup();
		paginator.trimOlder(80);
		const before = paginator.items.value;

		api.mockResolvedValueOnce(range(54, 25));
		await expect(paginator.fetchHistoryAt('0040', jumpOptions(() => false))).resolves.toBe('cancelled');

		const controller = new AbortController();
		const pending = Promise.withResolvers<MisskeyEntity[]>();
		api.mockReturnValueOnce(pending.promise);
		const fetch = paginator.fetchHistoryAt('0040', { signal: controller.signal, beforeApply: () => true });
		controller.abort();
		pending.resolve(range(54, 25));
		await expect(fetch).resolves.toBe('cancelled');

		expect(paginator.items.value).toBe(before);
	});

	test.each([
		['reload', async (paginator: Paginator<'notes/search-by-tag'>) => {
			api.mockResolvedValueOnce(range(100, 1));
			await paginator.reload();
		}],
		['trim', async (paginator: Paginator<'notes/search-by-tag'>) => {
			paginator.trimOlder(1);
		}],
		['removal', async (paginator: Paginator<'notes/search-by-tag'>) => {
			paginator.removeItem('0001');
		}],
	])('discards a response made stale by %s', async (_, interfere) => {
		const { paginator } = await setup();
		paginator.trimOlder(80);
		const pending = Promise.withResolvers<MisskeyEntity[]>();
		api.mockReturnValueOnce(pending.promise);
		const fetch = paginator.fetchHistoryAt('0040', jumpOptions());

		await interfere(paginator);
		pending.resolve(range(54, 25));

		await expect(fetch).resolves.toBe('stale');
		expect(paginator.items.value[0].id).toBe('0100');
	});

	test('does not revive a note removed from the middle of the window during the request', async () => {
		const { paginator, all } = await setup();
		paginator.trimOlder(80);
		const pending = Promise.withResolvers<MisskeyEntity[]>();
		api.mockReturnValueOnce(pending.promise);
		const fetch = paginator.fetchHistoryAt('0040', jumpOptions());

		paginator.removeItem('0090');
		pending.resolve(range(54, 25));
		await expect(fetch).resolves.toBe('stale');

		api.mockResolvedValueOnce(range(54, 25));
		await expect(paginator.fetchHistoryAt('0040', jumpOptions())).resolves.toBe('ok');
		expect(all()).not.toContain('0090');
		expect(all()).toHaveLength(99);
	});

	test('invalidates an in-flight fetchOlder when the window is replaced', async () => {
		const { paginator, all } = await setup(200);
		paginator.trimOlder(150);
		const pending = Promise.withResolvers<MisskeyEntity[]>();
		api.mockReturnValueOnce(pending.promise);
		const older = paginator.fetchOlder();

		api.mockResolvedValueOnce(range(54, 25));
		await expect(paginator.fetchHistoryAt('0040', jumpOptions())).resolves.toBe('ok');
		pending.resolve(range(150, 121));
		await older;

		expect(ids(paginator.items.value)).toEqual(rangeIds(54, 25));
		expect(all()).toEqual(rangeIds(200, 1));
		expect(paginator.fetchingOlder.value).toBe(false);
	});
});
