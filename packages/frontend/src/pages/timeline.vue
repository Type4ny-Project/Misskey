<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader v-model:tab="src" :actions="headerActions" :tabs="$i ? headerTabs : headerTabsWhenNotLogin" :swipable="true" :animateTabChanges="true" :displayMyAvatar="true" :canOmitTitle="true">
	<template #pinned>
		<div class="_spacer" :class="$style.pinned" style="--MI_SPACER-w: 800px;">
			<MkTip v-if="isBasicTimeline(src)" :k="`tl.${src}`" style="margin-bottom: var(--MI-margin);">
				{{ i18n.ts._timelineDescription[src] }}
			</MkTip>
			<MkPostForm v-if="prefer.r.showFixedPostForm.value || (src.startsWith('channel:') && prefer.r.showFixedPostFormInChannel)" :class="$style.postForm" class="_panel" fixed style="margin-bottom: var(--MI-margin);" :channel="src.startsWith('channel:') ? currentChannel : undefined"/>
		</div>
	</template>
	<div class="_spacer" :class="$style.main" style="--MI_SPACER-w: 800px;">
		<MkStreamingNotesTimeline
			ref="tlComponent"
			:key="src + withRenotes + withReplies + onlyFiles + withSensitive"
			:class="$style.tl"
			:src="(src.split(':')[0] as (BasicTimelineType | 'list' | 'channel' | 'antenna' | 'hashtag'))"
			:list="src.startsWith('list:') ? srcId : undefined"
			:channel="src.startsWith('channel:') ? srcId : undefined"
			:antenna="src.startsWith('antenna:') ? srcId : undefined"
			:hashtag="src.startsWith('hashtag:') ? srcId : undefined"
			:withRenotes="withRenotes"
			:withReplies="withReplies"
			:withSensitive="withSensitive"
			:onlyFiles="onlyFiles"
			:sound="true"
		/>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, watch, provide, useTemplateRef, ref, shallowRef, onMounted, onActivated, onDeactivated, onUnmounted } from 'vue';
import * as Misskey from 'misskey-js';
import type { Tab } from '@/components/global/MkPageHeader.tabs.vue';
import type { MenuItem } from '@/types/menu.js';
import type { BasicTimelineType } from '@/timelines.js';
import type { PageHeaderItem } from '@/types/page-header.js';
import type { TimelineHeaderItem } from '@/timeline-header.js';
import type { Cache } from '@/utility/cache.js';
import MkStreamingNotesTimeline from '@/components/MkStreamingNotesTimeline.vue';
import MkPostForm from '@/components/MkPostForm.vue';
import * as os from '@/os.js';
import { store } from '@/store.js';
import { i18n } from '@/i18n.js';
import { $i } from '@/i.js';
import { definePage } from '@/page.js';
import { antennasCache, userListsCache, favoritedChannelsCache } from '@/cache.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { deviceKind } from '@/utility/device-kind.js';
import { deepMerge } from '@/utility/merge.js';
import { miLocalStorage } from '@/local-storage.js';
import { availableBasicTimelines, hasWithReplies, isAvailableBasicTimeline, isBasicTimeline, basicTimelineIconClass } from '@/timelines.js';
import { prefer } from '@/preferences.js';
import { getTimelineHeaderItemDef, loadTimelineHeaderItems } from '@/timeline-header.js';
import { isLocalTimelineAvailable, isGlobalTimelineAvailable } from '@/scripts/get-timeline-available.js';

const tlComponent = useTemplateRef('tlComponent');

type TimelinePageSrc = BasicTimelineType | `list:${string}` | `channel:${string}` | `antenna:${string}` | `hashtag:${string}`;

const srcWhenNotSignin = ref<'local' | 'global'>(isAvailableBasicTimeline('local') ? 'local' : 'global');
const src = computed<TimelinePageSrc>({
	get: () => ($i ? store.r.tl.value.src : srcWhenNotSignin.value),
	set: (x) => saveSrc(x),
});
const srcId = computed<string | undefined>(() => src.value.includes(':') ? src.value.split(':')[1] : undefined);

const currentChannel = shallowRef<Misskey.entities.Channel | undefined>(undefined);
const timelineHashtagContext = ref<string | null>(null);

watch(src, async (newSrc) => {
	if (newSrc.startsWith('channel:')) {
		const channelId = newSrc.split(':')[1];
		currentChannel.value = undefined;
		const channel = await misskeyApi('channels/show', { channelId });
		if (src.value === newSrc) {
			currentChannel.value = channel;
		}
	} else {
		currentChannel.value = undefined;
	}
}, { immediate: true });

watch(src, (newSrc) => {
	if (newSrc.startsWith('hashtag:')) {
		const tag = newSrc.substring('hashtag:'.length);
		timelineHashtagContext.value = tag;
		store.set('postFormHashtags', tag);
		store.set('postFormWithHashtags', true);
	} else if (timelineHashtagContext.value != null && store.s.postFormHashtags === timelineHashtagContext.value) {
		store.set('postFormHashtags', '');
		store.set('postFormWithHashtags', false);
		timelineHashtagContext.value = null;
	}
}, { immediate: true });

const withRenotes = computed<boolean>({
	get: () => store.r.tl.value.filter.withRenotes,
	set: (x) => saveTlFilter('withRenotes', x),
});

// computed内での無限ループを防ぐためのフラグ
const localSocialTLFilterSwitchStore = ref<'withReplies' | 'onlyFiles' | false>(
	store.r.tl.value.filter.withReplies ? 'withReplies' :
	store.r.tl.value.filter.onlyFiles ? 'onlyFiles' :
	false,
);

const withReplies = computed<boolean>({
	get: () => {
		if (!$i) return false;
		if (['local', 'social'].includes(src.value) && localSocialTLFilterSwitchStore.value === 'onlyFiles') {
			return false;
		} else {
			return store.r.tl.value.filter.withReplies;
		}
	},
	set: (x) => saveTlFilter('withReplies', x),
});

const onlyFiles = computed<boolean>({
	get: () => {
		if (['local', 'social'].includes(src.value) && localSocialTLFilterSwitchStore.value === 'withReplies') {
			return false;
		} else {
			return store.r.tl.value.filter.onlyFiles;
		}
	},
	set: (x) => saveTlFilter('onlyFiles', x),
});

watch([withReplies, onlyFiles], ([withRepliesTo, onlyFilesTo]) => {
	if (withRepliesTo) {
		localSocialTLFilterSwitchStore.value = 'withReplies';
	} else if (onlyFilesTo) {
		localSocialTLFilterSwitchStore.value = 'onlyFiles';
	} else {
		localSocialTLFilterSwitchStore.value = false;
	}
});

const withSensitive = computed<boolean>({
	get: () => store.r.tl.value.filter.withSensitive,
	set: (x) => saveTlFilter('withSensitive', x),
});

const showFixedPostForm = prefer.model('showFixedPostForm');

// タブの名前は後から反映する。取得を待つと、タイムラインの表示まで遅れる
watch(store.r.timelineHeader, (items) => {
	loadTimelineHeaderItems(items);
}, { immediate: true });

let lastMenuRequest = 0;

/**
 * メニューに出す一覧を取得します。
 * 待っている間に別のメニューが選ばれたり画面を離れたりしたときは、undefinedを返します。
 */
async function fetchMenuItems<T>(cache: Cache<T>): Promise<T | undefined> {
	const request = ++lastMenuRequest;
	try {
		const value = await cache.fetch();
		return request === lastMenuRequest ? value : undefined;
	} catch (error) {
		if (request === lastMenuRequest) {
			os.alert({ type: 'error', text: i18n.ts.somethingHappened, error });
		}
		return undefined;
	}
}

function cancelMenuRequest() {
	lastMenuRequest++;
}

watch(src, cancelMenuRequest);

async function chooseList(ev: PointerEvent): Promise<void> {
	const anchorElement = ev.currentTarget ?? ev.target;
	const lists = await fetchMenuItems(userListsCache);
	if (lists == null) return;
	const items: (MenuItem | undefined)[] = [
		...lists.map(list => ({
			type: 'link' as const,
			text: list.name,
			to: `/timeline/list/${list.id}`,
		})),
		(lists.length === 0 ? undefined : { type: 'divider' }),
		{
			type: 'link' as const,
			icon: 'ti ti-plus',
			text: i18n.ts.createNew,
			to: '/my/lists',
		},
	];
	os.popupMenu(items.filter(i => i != null), anchorElement);
}

async function chooseAntenna(ev: PointerEvent): Promise<void> {
	const anchorElement = ev.currentTarget ?? ev.target;
	const antennas = await fetchMenuItems(antennasCache);
	if (antennas == null) return;
	const items: (MenuItem | undefined)[] = [
		...antennas.map(antenna => ({
			type: 'link' as const,
			text: antenna.name,
			indicate: antenna.hasUnreadNote,
			to: `/timeline/antenna/${antenna.id}`,
		})),
		(antennas.length === 0 ? undefined : { type: 'divider' }),
		{
			type: 'link' as const,
			icon: 'ti ti-plus',
			text: i18n.ts.createNew,
			to: '/my/antennas',
		},
	];
	os.popupMenu(items.filter(i => i != null), anchorElement);
}

async function chooseChannel(ev: PointerEvent): Promise<void> {
	const anchorElement = ev.currentTarget ?? ev.target;
	const channels = await fetchMenuItems(favoritedChannelsCache);
	if (channels == null) return;
	const items: (MenuItem | undefined)[] = [
		...channels.map(channel => {
			const lastReadedAt = miLocalStorage.getItemAsJson(`channelLastReadedAt:${channel.id}`) ?? null;
			const hasUnreadNote = (lastReadedAt && channel.lastNotedAt) ? Date.parse(channel.lastNotedAt) > lastReadedAt : !!(!lastReadedAt && channel.lastNotedAt);

			return {
				type: 'link' as const,
				text: channel.name,
				indicate: hasUnreadNote,
				to: `/channels/${channel.id}`,
			};
		}),
		(channels.length === 0 ? undefined : { type: 'divider' }),
		{
			type: 'link',
			icon: 'ti ti-plus',
			text: i18n.ts.createNew,
			to: '/channels/new',
		},
	];
	os.popupMenu(items.filter(i => i != null), anchorElement);
}

function saveSrc(newSrc: TimelinePageSrc): void {
	const out = deepMerge({ src: newSrc }, store.s.tl);

	if (newSrc.startsWith('userList:')) {
		const id = newSrc.substring('userList:'.length);
		out.userList = prefer.r.pinnedUserLists.value.find(l => l.id === id) ?? null;
	}

	store.set('tl', out);
	if (['local', 'global'].includes(newSrc)) {
		srcWhenNotSignin.value = newSrc as 'local' | 'global';
	}
}

function saveTlFilter(key: keyof typeof store.s.tl.filter, newValue: boolean) {
	if (key !== 'withReplies' || $i) {
		const out = deepMerge({ filter: { [key]: newValue } }, store.s.tl);
		store.set('tl', out);
	}
}

function switchTlIfNeeded() {
	if (isBasicTimeline(src.value) && !isAvailableBasicTimeline(src.value)) {
		src.value = availableBasicTimelines()[0];
	}
}

onMounted(() => {
	switchTlIfNeeded();
});
onActivated(() => {
	switchTlIfNeeded();
});
onDeactivated(cancelMenuRequest);
onUnmounted(() => {
	cancelMenuRequest();
	if (timelineHashtagContext.value != null && store.s.postFormHashtags === timelineHashtagContext.value) {
		store.set('postFormHashtags', '');
		store.set('postFormWithHashtags', false);
	}
});

const headerActions = computed<PageHeaderItem[]>(() => {
	const items: PageHeaderItem[] = [{
		icon: 'ti ti-dots',
		text: i18n.ts.options,
		handler: (ev) => {
			cancelMenuRequest();

			const menuItems: MenuItem[] = [];

			menuItems.push({
				type: 'switch',
				icon: 'ti ti-repeat',
				text: i18n.ts.showRenotes,
				ref: withRenotes,
			});

			if (isBasicTimeline(src.value) && hasWithReplies(src.value)) {
				menuItems.push({
					type: 'switch',
					icon: 'ti ti-messages',
					text: i18n.ts.showRepliesToOthersInTimeline,
					ref: withReplies,
					disabled: onlyFiles,
				});
			}

			menuItems.push({
				type: 'switch',
				icon: 'ti ti-eye-exclamation',
				text: i18n.ts.withSensitive,
				ref: withSensitive,
			}, {
				type: 'switch',
				icon: 'ti ti-photo',
				text: i18n.ts.fileAttachedOnly,
				ref: onlyFiles,
				disabled: isBasicTimeline(src.value) && hasWithReplies(src.value) ? withReplies : false,
			}, {
				type: 'divider',
			}, {
				type: 'switch',
				text: i18n.ts.showFixedPostForm,
				ref: showFixedPostForm,
			});

			os.popupMenu(menuItems, ev.currentTarget ?? ev.target);
		},
	}];

	if (deviceKind === 'desktop') {
		items.unshift({
			icon: 'ti ti-refresh',
			text: i18n.ts.reload,
			handler: () => {
				tlComponent.value?.reloadTimeline();
			},
		});
	}

	return items;
});

const headerTabs = computed(() => store.r.timelineHeader.value.map((tab: TimelineHeaderItem) => {
	if ((tab === 'local' || tab === 'social') && !isLocalTimelineAvailable) {
		return {};
	} else if (tab === 'global' && !isGlobalTimelineAvailable) {
		return {};
	}

	const tabDef = getTimelineHeaderItemDef(tab);
	if (!tabDef) {
		return {};
	}

	return {
		...(!['channels', 'antennas', 'lists'].includes(tab) ? {
			key: tab,
		} : {}),
		title: tabDef.title,
		icon: tabDef.icon,
		iconOnly: tabDef.iconOnly,
		...(tab === 'lists' ? {
			onClick: (ev: PointerEvent) => chooseList(ev),
		} : {}),
		...(tab === 'antennas' ? {
			onClick: (ev: PointerEvent) => chooseAntenna(ev),
		} : {}),
		...(tab === 'channels' ? {
			onClick: (ev: PointerEvent) => chooseChannel(ev),
		} : {}),
	};
}) as Tab[]);

const headerTabsWhenNotLogin = computed(() => [...availableBasicTimelines().map(tl => ({
	key: tl,
	title: i18n.ts._timelines[tl],
	icon: basicTimelineIconClass(tl),
	iconOnly: true,
}))] as Tab[]);

definePage(() => ({
	title: i18n.ts.timeline,
	icon: src.value.startsWith('hashtag:') ? 'ti ti-hash' : isBasicTimeline(src.value) ? basicTimelineIconClass(src.value) : 'ti ti-home',
}));
</script>

<style lang="scss" module>
.new {
	position: sticky;
	top: calc(var(--MI-stickyTop, 0px) + 16px);
	z-index: 1000;
	width: 100%;
	margin: calc(-0.675em - 8px) 0;

	&:first-child {
		margin-top: calc(-0.675em - 8px - var(--MI-margin));
	}
}

.newButton {
	display: block;
	margin: var(--MI-margin) auto 0 auto;
	padding: 8px 16px;
	border-radius: 32px;
}

.pinned.pinned {
	padding-bottom: 0;
}

.main.main {
	padding-top: 0;
}

.postForm {
	border-radius: var(--MI-radius);
}

.tl {
	background: var(--MI_THEME-bg);
	border-radius: var(--MI-radius);
	overflow: clip;
}
</style>
