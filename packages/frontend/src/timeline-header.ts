/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computed, shallowReactive } from 'vue';
import { i18n } from '@/i18n.js';
import {
	antennasCache,
	followedHashtagsCache,
	userChannelFollowingsCache,
	userChannelsCache,
	userFavoriteListsCache,
	userListsCache,
} from '@/cache.js';
import { isLocalTimelineAvailable, isGlobalTimelineAvailable } from '@/scripts/get-timeline-available.js';
import { store } from '@/store.js';
import { $i } from '@/i.js';

export type TimelineHeaderItem =
	'home' |
	'local' |
	'social' |
	'global' |
	'lists' |
	'antennas' |
	'channels' |
	`list:${string}` |
	`channel:${string}` |
	`antenna:${string}` |
	`hashtag:${string}` |
	'media' |
	`customTimeline:${string}`;

type TimelineHeaderItemsDef = {
	title: string;
	icon: string;
	iconOnly?: boolean;
};

type TimelineHeaderItemDefs = Record<string, TimelineHeaderItemsDef>;

type TimelineHeaderSource = {
	kind: 'list' | 'channel' | 'antenna' | 'hashtag';
	load: () => Promise<TimelineHeaderItemDefs>;
};

function starItem(title: string): TimelineHeaderItemsDef {
	return {
		title,
		icon: 'ti ti-star',
		iconOnly: true,
	};
}

function hashtagItem(tag: string): TimelineHeaderItemsDef {
	return {
		title: '#' + tag,
		icon: 'ti ti-hash',
		iconOnly: true,
	};
}

function channelItems(channels: { id: string; name: string; }[]): TimelineHeaderItemDefs {
	return Object.fromEntries(channels.map(x => ['channel:' + x.id, starItem(i18n.ts.channel + ':' + x.name)]));
}

// 並び順は、設定画面の追加候補の並び順になる
const sources: TimelineHeaderSource[] = [{
	kind: 'list',
	load: async () => Object.fromEntries((await userListsCache.fetch()).map(x => ['list:' + x.id, starItem(i18n.ts.lists + ':' + x.name)])),
}, {
	kind: 'channel',
	load: async () => channelItems(await userChannelsCache.fetch()),
}, {
	kind: 'channel',
	load: async () => channelItems(await userChannelFollowingsCache.fetch()),
}, {
	// お気に入りのリストは、以前から「channel:」のキーで保存されている
	kind: 'channel',
	load: async () => channelItems(await userFavoriteListsCache.fetch()),
}, {
	kind: 'antenna',
	load: async () => Object.fromEntries((await antennasCache.fetch()).map(x => ['antenna:' + x.id, starItem(i18n.ts.antennas + ':' + x.name)])),
}, {
	kind: 'hashtag',
	load: async () => Object.fromEntries((await followedHashtagsCache.fetch()).map(x => ['hashtag:' + x.tag, hashtagItem(x.tag)])),
}];

// 取得できた一覧だけが入る。まだ取得していない(または失敗した)ことと、空だったことを区別する
const loadedItems = shallowReactive(new Map<TimelineHeaderSource, TimelineHeaderItemDefs>());

const fixedItems: TimelineHeaderItemDefs = {
	home: {
		title: i18n.ts._timelines.home,
		icon: 'ti ti-home',
		iconOnly: true,
	},
	...(isLocalTimelineAvailable ? {
		local: {
			title: i18n.ts._timelines.local,
			icon: 'ti ti-planet',
			iconOnly: true,
		},
		social: {
			title: i18n.ts._timelines.social,
			icon: 'ti ti-universe',
			iconOnly: true,
		},
		media: {
			title: i18n.ts._timelines.media,
			icon: 'ti ti-photo',
			iconOnly: true,
		} } : {}),
	...(isGlobalTimelineAvailable ? { global: {
		title: i18n.ts._timelines.global,
		icon: 'ti ti-whirl',
		iconOnly: true,
	} } : {}),
	lists: {
		icon: 'ti ti-list',
		title: i18n.ts.lists,
		iconOnly: true,
	},
	antennas: {
		icon: 'ti ti-antenna',
		title: i18n.ts.antennas,
		iconOnly: true,
	},
	channels: {
		icon: 'ti ti-device-tv',
		title: i18n.ts.channel,
		iconOnly: true,
	},
};

const remoteLocalTimelineItems = computed<TimelineHeaderItemDefs>(() => Object.fromEntries(
	store.r.remoteLocalTimeline.value.map((t: { host: string; name: string; }) => ['remoteLocalTimeline:' + t.host.replace('https://', ''), starItem(t.name)]),
));

const timelineHeaderItemDefs = computed<TimelineHeaderItemDefs>(() => Object.assign(
	{},
	fixedItems,
	...sources.map(source => loadedItems.get(source)),
	remoteLocalTimelineItems.value,
));

/**
 * タブの名前や追加候補に使う一覧を取得します。
 * itemsを渡すと、その表示に必要な種類だけを取得します。省略するとすべて取得します。
 * 一部が失敗しても、取得できた分は反映します。
 * @returns すべて取得できたかどうか
 */
export async function loadTimelineHeaderItems(items?: readonly TimelineHeaderItem[]): Promise<boolean> {
	if ($i == null) return true;

	const targets = items == null ? sources : sources.filter(source => (
		// ハッシュタグの名前はキーから分かるので、表示するだけなら取得しない
		source.kind !== 'hashtag' && items.some(item => item.startsWith(source.kind + ':'))
	));

	const results = await Promise.allSettled(targets.map(async source => {
		loadedItems.set(source, await source.load());
	}));

	return results.every(result => result.status === 'fulfilled');
}

/** 現在分かっている、タブに追加できる項目を返します。 */
export function getTimelineHeaderItems(): TimelineHeaderItem[] {
	return Object.keys(timelineHeaderItemDefs.value) as TimelineHeaderItem[];
}

export function getTimelineHeaderItemDef(item: TimelineHeaderItem): TimelineHeaderItemsDef | undefined {
	const def = timelineHeaderItemDefs.value[item];
	if (def != null) return def;

	if (item.startsWith('hashtag:')) return hashtagItem(item.substring('hashtag:'.length));

	// 名前を取得できるまでは種類だけを示し、タブを先に使えるようにする
	const kind = item.split(':')[0];
	if (sources.some(source => source.kind === kind && !loadedItems.has(source))) {
		switch (kind) {
			case 'list': return starItem(i18n.ts.lists);
			case 'channel': return starItem(i18n.ts.channel);
			case 'antenna': return starItem(i18n.ts.antennas);
		}
	}

	return undefined;
}
