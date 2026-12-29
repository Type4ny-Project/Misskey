/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ref } from 'vue';
import locales from 'i18n';
import type { TimelineHeaderItem } from '@/timeline-header.js';

const state = vi.hoisted(() => ({
	i: { id: 'alice' } as { id: string } | null,
}));

const caches = vi.hoisted(() => ({
	userListsCache: { fetch: vi.fn() },
	userChannelsCache: { fetch: vi.fn() },
	userChannelFollowingsCache: { fetch: vi.fn() },
	userFavoriteListsCache: { fetch: vi.fn() },
	antennasCache: { fetch: vi.fn() },
	followedHashtagsCache: { fetch: vi.fn() },
}));

const remoteLocalTimeline = ref<{ host: string; name: string; }[]>([]);

vi.mock('@/cache.js', () => caches);
vi.mock('@/i.js', () => ({ get $i() { return state.i; } }));
vi.mock('@/store.js', () => ({ store: { r: { remoteLocalTimeline } } }));
vi.mock('@/scripts/get-timeline-available.js', () => ({
	isLocalTimelineAvailable: true,
	isGlobalTimelineAvailable: true,
}));

const STANDARD: TimelineHeaderItem[] = ['home', 'local', 'social', 'global', 'lists', 'antennas', 'channels'];

/** 呼ばれた一覧の名前を返す */
function fetched() {
	return Object.entries(caches).filter(([, cache]) => cache.fetch.mock.calls.length > 0).map(([name]) => name);
}

describe('timeline-header', () => {
	// 取得済みの一覧をモジュール内に持つため、テストごとに読み込み直す
	let header: typeof import('@/timeline-header.js');

	beforeEach(async () => {
		vi.resetModules();
		// 翻訳も読み込み直されるので、設定し直す
		const { updateI18n } = await import('@/i18n.js');
		updateI18n(locales['en-US']);

		state.i = { id: 'alice' };
		remoteLocalTimeline.value = [];
		caches.userListsCache.fetch.mockReset().mockResolvedValue([{ id: 'l1', name: 'List' }]);
		caches.userChannelsCache.fetch.mockReset().mockResolvedValue([{ id: 'c1', name: 'Owned' }]);
		caches.userChannelFollowingsCache.fetch.mockReset().mockResolvedValue([{ id: 'c2', name: 'Followed' }]);
		caches.userFavoriteListsCache.fetch.mockReset().mockResolvedValue([{ id: 'f1', name: 'Favorite' }]);
		caches.antennasCache.fetch.mockReset().mockResolvedValue([{ id: 'a1', name: 'Antenna' }]);
		caches.followedHashtagsCache.fetch.mockReset().mockResolvedValue([{ tag: 'misskey' }]);
		header = await import('@/timeline-header.js');
	});

	test('does not fetch anything just by being imported', () => {
		expect(fetched()).toEqual([]);
	});

	test('does not fetch anything for the standard tabs', async () => {
		expect(await header.loadTimelineHeaderItems(STANDARD)).toBe(true);
		expect(fetched()).toEqual([]);
		for (const item of STANDARD) expect(header.getTimelineHeaderItemDef(item)).toBeDefined();
	});

	test('does not fetch anything for pinned hashtags', async () => {
		await header.loadTimelineHeaderItems(['home', 'hashtag:cat']);
		expect(fetched()).toEqual([]);
		expect(header.getTimelineHeaderItemDef('hashtag:cat')).toMatchObject({ title: '#cat', icon: 'ti ti-hash' });
	});

	test.each<[TimelineHeaderItem, string[]]>([
		['list:l1', ['userListsCache']],
		['antenna:a1', ['antennasCache']],
		['channel:c1', ['userChannelsCache', 'userChannelFollowingsCache', 'userFavoriteListsCache']],
	])('fetches only what is needed for %s', async (item, expected) => {
		await header.loadTimelineHeaderItems([...STANDARD, item]);
		expect(fetched()).toEqual(expected);
	});

	test('fetches a list once even if several items of the same kind are pinned', async () => {
		await header.loadTimelineHeaderItems(['list:l1', 'list:l2', 'list:l3']);
		expect(caches.userListsCache.fetch).toHaveBeenCalledTimes(1);
	});

	test('starts the requests in parallel', () => {
		for (const cache of Object.values(caches)) cache.fetch.mockReturnValue(new Promise(() => {}));
		header.loadTimelineHeaderItems();
		expect(fetched()).toHaveLength(6);
	});

	test('keeps pinned tabs usable until their names are known', async () => {
		const before = header.getTimelineHeaderItemDef('list:l1');
		expect(before).toMatchObject({ icon: 'ti ti-star', iconOnly: true });

		await header.loadTimelineHeaderItems(['list:l1']);
		const after = header.getTimelineHeaderItemDef('list:l1');
		expect(after?.title).toMatch(/:List$/);
		// 名前が分かっても、アイコンや幅は変わらない
		expect(after).toMatchObject({ icon: before!.icon, iconOnly: before!.iconOnly });
	});

	test('resolves favorite lists saved with the "channel:" key', async () => {
		await header.loadTimelineHeaderItems(['channel:f1']);
		expect(header.getTimelineHeaderItemDef('channel:f1')?.title).toMatch(/:Favorite$/);
	});

	test('hides an item only after confirming that it no longer exists', async () => {
		expect(header.getTimelineHeaderItemDef('list:removed')).toBeDefined();
		await header.loadTimelineHeaderItems(['list:removed']);
		expect(header.getTimelineHeaderItemDef('list:removed')).toBeUndefined();
	});

	test('keeps the tab when the list could not be fetched, and can retry', async () => {
		caches.userListsCache.fetch.mockRejectedValueOnce(new Error('503'));
		expect(await header.loadTimelineHeaderItems(['list:l1', 'antenna:a1'])).toBe(false);
		expect(header.getTimelineHeaderItemDef('list:l1')).toBeDefined();
		expect(header.getTimelineHeaderItemDef('antenna:a1')?.title).toMatch(/:Antenna$/);

		expect(await header.loadTimelineHeaderItems(['list:l1'])).toBe(true);
		expect(header.getTimelineHeaderItemDef('list:l1')?.title).toMatch(/:List$/);
	});

	test('does not treat a channel as removed while one of its sources is missing', async () => {
		caches.userFavoriteListsCache.fetch.mockRejectedValueOnce(new Error('503'));
		await header.loadTimelineHeaderItems(['channel:f1']);
		expect(header.getTimelineHeaderItemDef('channel:f1')).toBeDefined();
	});

	test('lists every candidate in the same order as before for the settings page', async () => {
		remoteLocalTimeline.value = [{ host: 'https://example.com', name: 'Remote' }];
		expect(await header.loadTimelineHeaderItems()).toBe(true);
		expect(header.getTimelineHeaderItems()).toEqual([
			'home', 'local', 'social', 'media', 'global', 'lists', 'antennas', 'channels',
			'list:l1', 'channel:c1', 'channel:c2', 'channel:f1', 'antenna:a1', 'hashtag:misskey',
			'remoteLocalTimeline:example.com',
		]);
	});

	test('does not fetch anything when signed out', async () => {
		state.i = null;
		expect(await header.loadTimelineHeaderItems()).toBe(true);
		expect(fetched()).toEqual([]);
	});
});
