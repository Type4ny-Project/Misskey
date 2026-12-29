<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<component
	:is="prefer.s.enablePullToRefresh ? MkPullToRefresh : 'div'"
	v-bind="prefer.s.enablePullToRefresh ? { refresher: () => reloadTimeline(), syncScrollLock: true } : {}"
>
	<MkLoading v-if="paginator.fetching.value"/>

	<MkError v-else-if="paginator.error.value" @retry="reloadTimeline()"/>

	<div v-else-if="paginator.items.value.length === 0" key="_empty_">
		<slot name="empty"><MkResult type="empty" :text="i18n.ts.noNotes"/></slot>
	</div>

	<div v-else ref="rootEl">
		<div v-if="paginator.hasNewerHistory.value" :class="$style.history">
			<button class="_button" :class="$style.more" :disabled="historyLoading" @click="restoreNewerHistory()">
				<MkLoading v-if="historyLoading" :em="true"/>
				<template v-else>{{ newerHistoryFailed ? i18n.ts.retry : i18n.ts.loadMore }}</template>
			</button>
			<button v-if="newerHistoryFailed" class="_button" :class="$style.more" @click="reloadToNewest()">{{ i18n.ts.reload }}</button>
		</div>
		<div v-if="paginator.queuedAheadItemsCount.value > 0" :class="[$style.new, { [$style.overlay]: useVirtualScroll }]">
			<div :class="$style.newContent">
				<div :class="$style.newBg1"></div>
				<div :class="$style.newBg2"></div>
				<button class="_button" :class="$style.newButton" @click="releaseQueue()"><i class="ti ti-circle-arrow-up"></i> {{ i18n.ts.newNote }}</button>
			</div>
		</div>
		<component
			:is="prefer.s.animation && !useVirtualScroll ? TransitionGroup : 'div'"
			ref="listEl"
			:class="[$style.notes, { [$style.virtual]: useVirtualScroll }]"
			:style="useVirtualScroll ? { paddingTop: `${virtualList.paddingTop.value}px`, paddingBottom: `${virtualList.paddingBottom.value}px` } : undefined"
			:enterActiveClass="$style.transition_x_enterActive"
			:leaveActiveClass="$style.transition_x_leaveActive"
			:enterFromClass="$style.transition_x_enterFrom"
			:leaveToClass="$style.transition_x_leaveTo"
			:moveClass="$style.transition_x_move"
			tag="div"
		>
			<template v-for="{ item: note, index: i } in virtualList.rows.value" :key="note.id">
				<div v-if="i > 0 && isSeparatorNeeded(paginator.items.value[i -1].createdAt, note.createdAt)" :data-scroll-anchor="note.id" :data-virtual-id="useVirtualScroll ? note.id : undefined">
					<div :class="$style.date">
						<span><i class="ti ti-chevron-up"></i> {{ getSeparatorInfo(paginator.items.value[i -1].createdAt, note.createdAt)?.prevText }}</span>
						<span style="height: 1em; width: 1px; background: var(--MI_THEME-divider);"></span>
						<span>{{ getSeparatorInfo(paginator.items.value[i -1].createdAt, note.createdAt)?.nextText }} <i class="ti ti-chevron-down"></i></span>
					</div>
					<MkNote :class="$style.note" :note="note" :withHardMute="true"/>
				</div>
				<div v-else-if="note._shouldInsertAd_" :data-scroll-anchor="note.id" :data-virtual-id="useVirtualScroll ? note.id : undefined">
					<MkNote :class="$style.note" :note="note" :withHardMute="true"/>
					<div :class="$style.ad">
						<MkAd :preferForms="['horizontal', 'horizontal-big']"/>
					</div>
				</div>
				<MkNote v-else :class="$style.note" :note="note" :withHardMute="true" :data-scroll-anchor="note.id" :data-virtual-id="useVirtualScroll ? note.id : undefined"/>
			</template>
		</component>
		<button v-show="paginator.canFetchOlder.value" key="_more_" v-appear="prefer.s.enableInfiniteScroll ? paginator.fetchOlder : null" :disabled="paginator.fetchingOlder.value" class="_button" :class="$style.more" @click="paginator.fetchOlder">
			<div v-if="!paginator.fetchingOlder.value">{{ i18n.ts.loadMore }}</div>
			<MkLoading v-else :inline="true"/>
		</button>
	</div>
</component>
</template>

<script lang="ts" setup>
import { computed, watch, onUnmounted, onDeactivated, provide, useTemplateRef, TransitionGroup, onMounted, shallowRef, ref, markRaw } from 'vue';
import * as Misskey from 'misskey-js';
import { useInterval } from '@@/js/use-interval.js';
import { useDocumentVisibility } from '@@/js/use-document-visibility.js';
import { getScrollContainer, scrollToTop as scrollElementToTop } from '@@/js/scroll.js';
import type { BasicTimelineType } from '@/timelines.js';
import type { SoundStore } from '@/preferences/def.js';
import type { IPaginator, MisskeyEntity } from '@/utility/paginator.js';
import MkPullToRefresh from '@/components/MkPullToRefresh.vue';
import { useStream } from '@/stream.js';
import * as sound from '@/utility/sound.js';
import { $i } from '@/i.js';
import { instance } from '@/instance.js';
import { prefer } from '@/preferences.js';
import { store } from '@/store.js';
import MkNote from '@/components/MkNote.vue';
import MkButton from '@/components/MkButton.vue';
import { i18n } from '@/i18n.js';
import { DI } from '@/di.js';
import { useGlobalEvent } from '@/events.js';
import { isSeparatorNeeded, getSeparatorInfo } from '@/utility/timeline-date-separate.js';
import { Paginator } from '@/utility/paginator.js';
import { MIN_OVERSCAN_ITEMS, useVirtualList } from '@/composables/use-virtual-list.js';
import { provideTimelineImagePreload } from '@/composables/use-lazy-image.js';
import { useScrollTopSuppression } from '@/composables/use-scroll-top-suppression.js';
import type { ScrollTopOperation } from '@/composables/use-scroll-top-suppression.js';
import { NoteStateStore } from '@/utility/note-state-store.js';
import { getNewerTrimCount, getOlderTrimCount, shouldPrefetchNewerHistory } from '@/utility/timeline-window.js';
import { createTimelineThumbnailCache } from '@/utility/timeline-thumbnail-cache.js';

const props = withDefaults(defineProps<{
	src: BasicTimelineType | 'mentions' | 'directs' | 'list' | 'antenna' | 'channel' | 'role' | 'hashtag';
	list?: string;
	antenna?: string;
	channel?: string;
	hashtag?: string;
	role?: string;
	sound?: boolean;
	customSound?: SoundStore | null;
	withRenotes?: boolean;
	withReplies?: boolean;
	withSensitive?: boolean;
	onlyFiles?: boolean;
}>(), {
	withRenotes: true,
	withReplies: false,
	withSensitive: true,
	onlyFiles: false,
	sound: false,
	customSound: null,
});

provide('inTimeline', true);
provide('tl_withSensitive', computed(() => props.withSensitive));
provide(DI.inChannel, computed(() => props.src === 'channel' ? props.channel ?? null : null));

let paginator: IPaginator<Misskey.entities.Note>;

if (props.src === 'antenna') {
	paginator = markRaw(new Paginator('antennas/notes', {
		computedParams: computed(() => ({
			antennaId: props.antenna!,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'home') {
	paginator = markRaw(new Paginator('notes/timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'local') {
	paginator = markRaw(new Paginator('notes/local-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: props.onlyFiles ? true : undefined,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'social') {
	paginator = markRaw(new Paginator('notes/hybrid-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: props.onlyFiles ? true : undefined,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'global') {
	paginator = markRaw(new Paginator('notes/global-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'media') {
	paginator = markRaw(new Paginator('notes/media-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'mentions') {
	paginator = markRaw(new Paginator('notes/mentions', {
		useShallowRef: true,
	}));
} else if (props.src === 'directs') {
	paginator = markRaw(new Paginator('notes/mentions', {
		params: {
			visibility: 'specified',
		},
		useShallowRef: true,
	}));
} else if (props.src === 'list') {
	paginator = markRaw(new Paginator('notes/user-list-timeline', {
		computedParams: computed(() => ({
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
			listId: props.list!,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'channel') {
	paginator = markRaw(new Paginator('channels/timeline', {
		computedParams: computed(() => ({
			channelId: props.channel!,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'hashtag') {
	paginator = markRaw(new Paginator('notes/search-by-tag', {
		computedParams: computed(() => ({
			tag: props.hashtag!,
			withFiles: props.onlyFiles ? true : undefined,
		})),
		useShallowRef: true,
	}));
} else if (props.src === 'role') {
	paginator = markRaw(new Paginator('roles/notes', {
		computedParams: computed(() => ({
			roleId: props.role!,
		})),
		useShallowRef: true,
	}));
} else {
	throw new Error('Unrecognized timeline type: ' + props.src);
}

onMounted(() => {
	paginator.init();

	if (paginator.computedParams) {
		watch(paginator.computedParams, () => {
			reloadTimeline();
		}, { immediate: false, deep: true });
	}
});

// 設定の変更はリロード後に反映する
const useVirtualScroll = prefer.s['experimental.enableTimelineVirtualScroll'];
const visibility = useDocumentVisibility();

if (useVirtualScroll) {
	// 描画範囲から外れたノートも、リアクションの更新やCWの開閉状態などを維持する
	const noteStateStore = new NoteStateStore();
	provide(DI.noteStateStore, noteStateStore);
	watch(paginator.items, (items) => {
		noteStateStore.retain(new Set(items.map(x => x.id)));
	});
	onUnmounted(() => {
		noteStateStore.dispose();
	});

	const thumbnailCache = createTimelineThumbnailCache();
	provide(DI.timelineThumbnailCache, thumbnailCache);
	watch(visibility, state => {
		if (state === 'hidden') thumbnailCache.clear();
	});
	onDeactivated(() => {
		thumbnailCache.clear();
		clearDeferredSound();
	});
	onUnmounted(() => {
		thumbnailCache.clear();
		clearDeferredSound();
	});
}

// アニメーション有効かつ virtual scroll 無効のときは TransitionGroup のインスタンスになるため、要素のときだけ使う
const listElRef = useTemplateRef<unknown>('listEl');
const listEl = computed<HTMLElement | null>(() => listElRef.value instanceof HTMLElement ? listElRef.value : null);

const scrollTopSuppression = useScrollTopSuppression();

const virtualList = useVirtualList({
	items: paginator.items,
	listEl,
	enabled: useVirtualScroll,
	// MkNote の contain-intrinsic-size と合わせる
	estimatedItemHeight: 150,
	animatePrepend: prefer.s.animation,
	isScrollCorrectionSuppressed: scrollTopSuppression.isSuppressing,
});

let lastIsTop = true;

function isTop() {
	if (scrollContainer == null) return lastIsTop;
	const el = rootEl.value;
	if (el == null || !el.isConnected || !scrollContainer.isConnected) return lastIsTop;
	const scrollTop = scrollContainer.scrollTop;
	const tlTop = el.offsetTop - scrollContainer.offsetTop;
	lastIsTop = scrollTop <= tlTop;
	return lastIsTop;
}

let scrollContainer: HTMLElement | null = null;

function onScrollContainerScroll() {
	const el = rootEl.value;
	if (scrollContainer == null || el == null || !el.isConnected || !scrollContainer.isConnected) return;
	if (isTop()) paginator.releaseQueue();
}

const rootEl = useTemplateRef('rootEl');
watch(rootEl, (el) => {
	if (el && scrollContainer == null) {
		scrollContainer = getScrollContainer(el);
		if (scrollContainer == null) return;
		scrollContainer.addEventListener('scroll', onScrollContainerScroll, { passive: true }); // ほんとはscrollendにしたいけどiosが非対応
	}
}, { immediate: true });

onUnmounted(() => {
	if (scrollContainer) {
		scrollContainer.removeEventListener('scroll', onScrollContainerScroll);
	}
});

const newerHistoryFailed = ref(false);
const historyLoading = computed(() => paginator.fetchingNewerHistory.value || scrollTopSuppression.isActive());

function isListVisible(): boolean {
	const el = listEl.value;
	return el != null && el.isConnected && el.getClientRects().length > 0 && window.document.visibilityState !== 'hidden';
}

function maintainWindow() {
	if (scrollTopSuppression.isActive()) return;

	const rows = virtualList.rows.value;
	if (rows.length === 0) return;

	const visibleStart = rows[0].index;
	const visibleEnd = rows[rows.length - 1].index + 1;
	const itemCount = paginator.items.value.length;

	const newerTrimCount = getNewerTrimCount(itemCount, visibleStart);
	const olderTrimCount = getOlderTrimCount(itemCount, visibleEnd);
	if (newerTrimCount > 0 || olderTrimCount > 0) {
		if (!isListVisible()) return;
		if (newerTrimCount > 0 && paginator.trimNewer(newerTrimCount) > 0) return;
		if (olderTrimCount > 0 && paginator.trimOlder(olderTrimCount) > 0) return;
	}

	if (
		prefer.s.enableInfiniteScroll &&
		!newerHistoryFailed.value &&
		shouldPrefetchNewerHistory(visibleStart, paginator.hasNewerHistory.value)
	) {
		void restoreNewerHistory();
	}
}

async function restoreNewerHistory() {
	if (scrollTopSuppression.isActive()) return;
	if (paginator.fetchingNewerHistory.value || !isListVisible()) return;
	const result = await paginator.fetchNewerHistory({
		// 先頭ちょうどでも追加前の先頭アイテムが動かないよう、items 変更直前にアンカーを保持する
		beforeApply: () => {
			if (scrollTopSuppression.isActive()) return false;
			if (!isListVisible()) return false;
			virtualList.keepAnchorForPrepend();
			return true;
		},
	});
	if (result === 'ok') {
		newerHistoryFailed.value = false;
	} else if (result === 'failed' && isListVisible() && paginator.hasNewerHistory.value) {
		newerHistoryFailed.value = true;
	} else if (result === 'stale' || result === 'cancelled') {
		// 再読込やトリム、先頭移動で古くなったフェッチの完了後に、新しい状態で再開する
		maintainWindow();
	}
}

async function scrollToTop(container: HTMLElement) {
	const existing = scrollTopSuppression.current();
	if (existing?.isActive() && existing.container === container) {
		// 同じ先頭移動の連打・再選択は進行中の移動とリクエストを再利用する
		existing.restart();
		return;
	}
	clearDeferredSound();

	const operation = scrollTopSuppression.begin(container, () => {
		if (!scrollTopSuppression.isActive() && isListVisible()) maintainWindow();
	});
	const refresh = paginator.hasNewerHistory.value
		? paginator.refreshNewest({
			signal: operation.signal,
			beforeApply: async () => {
				const reached = await operation.arrival;
				if (!reached || !operation.isActive() || !operation.isAtTop()) return false;
				if (!isListVisible()) return false;
				virtualList.forgetAnchor();
				adInsertionCounter = 0;
				newerHistoryFailed.value = false;
				return true;
			},
		})
		: Promise.resolve(null);
	const [result] = await Promise.all([refresh, operation.arrival]);
	if (!operation.isActive()) return;
	operation.cancel();
	if (result === 'ok') {
		newerHistoryFailed.value = false;
	} else if (result === 'failed') {
		newerHistoryFailed.value = paginator.hasNewerHistory.value;
	}
	if (isListVisible()) maintainWindow();
}

if (useVirtualScroll) {
	useGlobalEvent('scrollToTop', (container) => {
		if (container !== scrollContainer || !isListVisible() || paginator.fetching.value) return;
		void scrollToTop(container);
	});

	watch(
		[virtualList.rows, paginator.fetchingOlder, paginator.hasNewerHistory],
		maintainWindow,
		{ flush: 'post' },
	);

	const preloadIds = provideTimelineImagePreload();
	const emptyPreloadIds = preloadIds.value;
	// 高速で通過する行は従来の遅延読み込みに任せ、表示範囲が落ち着いたら前後のサムネイルも読み込む。
	watch([virtualList.visibleRange, virtualList.rows, visibility], ([range, rows, state], _old, onCleanup) => {
		if (state === 'hidden' || rows.length === 0 || range.end <= range.start) return;
		const timer = window.setTimeout(() => {
			const start = range.start - MIN_OVERSCAN_ITEMS;
			const end = range.end + MIN_OVERSCAN_ITEMS;
			const ids = new Set<string>();
			for (const row of rows) {
				if (row.index >= start && row.index < end) ids.add(row.item.id);
			}
			preloadIds.value = ids;
		}, 300);
		onCleanup(() => {
			window.clearTimeout(timer);
			if (preloadIds.value.size > 0) preloadIds.value = emptyPreloadIds;
		});
	}, { immediate: true, flush: 'post' });
}

let isPausingUpdate = false;

watch(visibility, () => {
	if (visibility.value === 'hidden') {
		isPausingUpdate = true;
		scrollTopSuppression.cancel();
		clearDeferredSound();
	} else { // 'visible'
		isPausingUpdate = false;
		const el = rootEl.value;
		if (isTop() && !paginator.hasNewerHistory.value && el != null && el.isConnected) releaseQueue();
		if (useVirtualScroll) maintainWindow();
	}
});

let adInsertionCounter = 0;

const MIN_POLLING_INTERVAL = 1000 * 10;
const POLLING_INTERVAL =
	prefer.s.pollingInterval === 1 ? MIN_POLLING_INTERVAL * 1.5 * 1.5 :
	prefer.s.pollingInterval === 2 ? MIN_POLLING_INTERVAL * 1.5 :
	prefer.s.pollingInterval === 3 ? MIN_POLLING_INTERVAL :
	MIN_POLLING_INTERVAL;

if (!store.s.realtimeMode) {
	// TODO: 先頭のノートの作成日時が1日以上前であれば流速が遅いTLと見做してインターバルを通常より延ばす
	useInterval(async () => {
		paginator.fetchNewer({
			toQueue: !isTop() || isPausingUpdate,
		});
	}, POLLING_INTERVAL, {
		immediate: false,
		afterMounted: true,
	});

	useGlobalEvent('notePosted', (note) => {
		paginator.fetchNewer({
			toQueue: !isTop() || isPausingUpdate,
		});
	});
}

useGlobalEvent('noteDeleted', (noteId) => {
	paginator.removeItem(noteId);
});

useGlobalEvent('noteUpdated', (note) => {
	paginator.updateItem(note.id, () => note as typeof paginator.items.value[number]);
});

function releaseQueue() {
	// 履歴の途中から新着ボタンで先頭へ戻るときは、間のノートを飛ばして繋がないよう最新を取得する。
	// 取得中も旧リストを残し、先頭へ移動し終わってから切り替える。
	if (paginator.hasNewerHistory.value) {
		if (rootEl.value == null || scrollContainer == null) return;
		scrollElementToTop(rootEl.value);
		void scrollToTop(scrollContainer);
		return;
	}

	// 先頭へ戻るので、表示中のノートを維持するためのスクロール補正はしない
	virtualList.forgetAnchor();
	paginator.releaseQueue();
	if (rootEl.value != null) scrollElementToTop(rootEl.value);
}

let deferredSound: (() => void) | null = null;
let deferredSoundFrame: number | null = null;

function clearDeferredSound() {
	if (deferredSoundFrame != null) {
		window.cancelAnimationFrame(deferredSoundFrame);
		deferredSoundFrame = null;
	}
	deferredSound = null;
}

function playNoteSound(customSound: SoundStore | null, operationType: 'noteMy' | 'note') {
	if (customSound) {
		void sound.playMisskeySfxFile(customSound);
	} else {
		sound.playMisskeySfx(operationType);
	}
}

function deferNoteSound(operation: ScrollTopOperation, operationType: 'noteMy' | 'note') {
	if (deferredSound != null) return;
	const customSound = props.customSound ?? null;
	const play = () => playNoteSound(customSound, operationType);
	deferredSound = play;
	void operation.arrival.then((reached) => {
		if (deferredSound !== play) return;
		if (!reached) {
			deferredSound = null;
			return;
		}
		// 先頭が描画された次のフレームで既存の再生処理を呼ぶ
		deferredSoundFrame = window.requestAnimationFrame(() => {
			deferredSoundFrame = window.requestAnimationFrame(() => {
				deferredSoundFrame = null;
				if (deferredSound !== play) return;
				deferredSound = null;
				play();
			});
		});
	});
}

function prepend(note: Misskey.entities.Note & MisskeyEntity) {
	adInsertionCounter++;

	if (instance.notesPerOneAd > 0 && adInsertionCounter % instance.notesPerOneAd === 0) {
		note._shouldInsertAd_ = true;
	}

	if (isTop() && !isPausingUpdate) {
		paginator.prepend(note);
	} else {
		paginator.enqueue(note);
	}

	if (props.sound) {
		const operationType: 'noteMy' | 'note' = $i && note.userId === $i.id ? 'noteMy' : 'note';
		const operation = useVirtualScroll ? scrollTopSuppression.current() : null;
		if (operation?.isSuppressing() && !sound.isAudioContextInitialized() && !sound.isMute()) {
			deferNoteSound(operation, operationType);
		} else {
			playNoteSound(props.customSound ?? null, operationType);
		}
	}
}

const stream = store.s.realtimeMode ? useStream() : null;

const connections = {
	antenna: null as Misskey.IChannelConnection<Misskey.Channels['antenna']> | null,
	homeTimeline: null as Misskey.IChannelConnection<Misskey.Channels['homeTimeline']> | null,
	localTimeline: null as Misskey.IChannelConnection<Misskey.Channels['localTimeline']> | null,
	hybridTimeline: null as Misskey.IChannelConnection<Misskey.Channels['hybridTimeline']> | null,
	globalTimeline: null as Misskey.IChannelConnection<Misskey.Channels['globalTimeline']> | null,
	main: null as Misskey.IChannelConnection<Misskey.Channels['main']> | null,
	userList: null as Misskey.IChannelConnection<Misskey.Channels['userList']> | null,
	channel: null as Misskey.IChannelConnection<Misskey.Channels['channel']> | null,
	hashtag: null as Misskey.IChannelConnection<Misskey.Channels['hashtag']> | null,
	roleTimeline: null as Misskey.IChannelConnection<Misskey.Channels['roleTimeline']> | null,
	mediaTimeline: null as Misskey.IChannelConnection<Misskey.Channels['mediaTimeline']> | null,
};

function connectChannel() {
	if (stream == null) return;
	if (props.src === 'antenna') {
		if (props.antenna == null) return;
		connections.antenna = stream.useChannel('antenna', {
			antennaId: props.antenna,
		});
		connections.antenna.on('note', prepend);
	} else if (props.src === 'home') {
		connections.homeTimeline = stream.useChannel('homeTimeline', {
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
		});
		connections.main = stream.useChannel('main');
		connections.homeTimeline.on('note', prepend);
	} else if (props.src === 'local') {
		connections.localTimeline = stream.useChannel('localTimeline', {
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: props.onlyFiles ? true : undefined,
		});
		connections.localTimeline.on('note', prepend);
	} else if (props.src === 'social') {
		connections.hybridTimeline = stream.useChannel('hybridTimeline', {
			withRenotes: props.withRenotes,
			withReplies: props.withReplies,
			withFiles: props.onlyFiles ? true : undefined,
		});
		connections.hybridTimeline.on('note', prepend);
	} else if (props.src === 'global') {
		connections.globalTimeline = stream.useChannel('globalTimeline', {
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
		});
		connections.globalTimeline.on('note', prepend);
	} else if (props.src === 'media') {
		connections.mediaTimeline = stream.useChannel('mediaTimeline', {
			withRenotes: props.withRenotes,
		});
		connections.mediaTimeline.on('note', prepend);
	} else if (props.src === 'mentions') {
		connections.main = stream.useChannel('main');
		connections.main.on('mention', prepend);
	} else if (props.src === 'directs') {
		connections.main = stream.useChannel('main');
		connections.main.on('mention', note => {
			if (note.visibility === 'specified') {
				prepend(note);
			}
		});
	} else if (props.src === 'list') {
		if (props.list == null) return;
		connections.userList = stream.useChannel('userList', {
			withRenotes: props.withRenotes,
			withFiles: props.onlyFiles ? true : undefined,
			listId: props.list,
		});
		connections.userList.on('note', prepend);
	} else if (props.src === 'channel') {
		if (props.channel == null) return;
		connections.channel = stream.useChannel('channel', {
			channelId: props.channel,
		});
		connections.channel.on('note', prepend);
	} else if (props.src === 'hashtag') {
		if (props.hashtag == null) return;
		connections.hashtag = stream.useChannel('hashtag', {
			q: [[props.hashtag]],
		});
		connections.hashtag.on('note', note => {
			if (props.onlyFiles && (note.fileIds == null || note.fileIds.length === 0)) return;
			prepend(note);
		});
	} else if (props.src === 'role') {
		if (props.role == null) return;
		connections.roleTimeline = stream.useChannel('roleTimeline', {
			roleId: props.role,
		});
		connections.roleTimeline.on('note', prepend);
	}
}

function disconnectChannel() {
	for (const key in connections) {
		const conn = connections[key as keyof typeof connections];
		if (conn != null) {
			conn.dispose();
			connections[key as keyof typeof connections] = null;
		}
	}
}

if (store.s.realtimeMode) {
	connectChannel();
}

watch(() => [props.list, props.antenna, props.channel, props.hashtag, props.role, props.withRenotes, props.onlyFiles], () => {
	if (store.s.realtimeMode) {
		disconnectChannel();
		connectChannel();
	}
});
watch(() => props.withSensitive, reloadTimeline);

onUnmounted(() => {
	disconnectChannel();
});

function reloadToNewest() {
	virtualList.forgetAnchor();
	if (rootEl.value != null) scrollElementToTop(rootEl.value);
	reloadTimeline();
}

function reloadTimeline() {
	scrollTopSuppression.cancel();
	clearDeferredSound();
	lastIsTop = true;
	adInsertionCounter = 0;
	newerHistoryFailed.value = false;
	return paginator.reload();
}

defineExpose({
	reloadTimeline,
});
</script>

<style lang="scss" module>
.transition_x_move {
	transition: transform 0.7s cubic-bezier(0.23, 1, 0.32, 1);
}

.transition_x_enterActive {
	transition: transform 0.7s cubic-bezier(0.23, 1, 0.32, 1), opacity 0.7s cubic-bezier(0.23, 1, 0.32, 1);

	&.note,
	.note {
		/* Skip Note Rendering有効時、TransitionGroupでnoteを追加するときに一瞬がくっとなる問題を抑制する */
		content-visibility: visible !important;
	}
}

.transition_x_leaveActive {
	transition: height 0.2s cubic-bezier(0,.5,.5,1), opacity 0.2s cubic-bezier(0,.5,.5,1);
}

.transition_x_enterFrom {
	opacity: 0;
	transform: translateY(max(-64px, -100%));
}

@supports (interpolate-size: allow-keywords) {
	.transition_x_leaveTo {
		interpolate-size: allow-keywords; // heightのtransitionを動作させるために必要
		height: 0;
	}
}

.transition_x_leaveTo {
	opacity: 0;
}

.notes {
	container-type: inline-size;
	background: var(--MI_THEME-panel);

	&.virtual {
		// スクロール位置の補正は useVirtualList で行うため、ブラウザのスクロールアンカーと二重にならないようにする
		overflow-anchor: none;

		.note {
			// 描画範囲外のノートはそもそも描画しないので、Skip Note Renderingは不要。
			// 有効だと描画した直後に仮の高さから実際の高さへ変わり、計測が遅れて一瞬ずれる
			content-visibility: visible !important;
		}
	}
}

.note:not(:empty) {
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}

.history {
	display: flex;
}

.new {
	--gapFill: 0.5px; // 上位ヘッダーの高さにフォントの関係などで少数が含まれると、レンダリングエンジンによっては隙間が表示されてしまうため、隙間を隠すために少しずらす

	position: sticky;
	top: calc(var(--MI-stickyTop, 0px) - var(--gapFill));
	z-index: 1000;
	width: 100%;
	box-sizing: border-box;

	// 新着通知が現れたとき、計測済みの仮想行を押し下げない。
	&.overlay {
		height: 0;
	}
}

.newContent {
	position: relative;
	padding: calc(10px + var(--gapFill)) 0 10px 0;
}

/* 疑似progressive blur */
.newBg1, .newBg2 {
	position: absolute;
	top: 0;
	left: 0;
	right: 0;
	bottom: 0;
}

.newBg1 {
	height: 100%;
	-webkit-backdrop-filter: var(--MI-blur, blur(2px));
	backdrop-filter: var(--MI-blur, blur(2px));
	mask-image: linear-gradient( /* 疑似Easing Linear Gradients */
		to top,
		rgb(0 0 0 / 0%) 0%,
		rgb(0 0 0 / 4.9%) 7.75%,
		rgb(0 0 0 / 10.4%) 11.25%,
		rgb(0 0 0 / 45%) 23.55%,
		rgb(0 0 0 / 55%) 26.45%,
		rgb(0 0 0 / 89.6%) 38.75%,
		rgb(0 0 0 / 95.1%) 42.25%,
		rgb(0 0 0 / 100%) 50%
	);
}

.newBg2 {
	height: 75%;
	-webkit-backdrop-filter: var(--MI-blur, blur(4px));
	backdrop-filter: var(--MI-blur, blur(4px));
	mask-image: linear-gradient( /* 疑似Easing Linear Gradients */
		to top,
		rgb(0 0 0 / 0%) 0%,
		rgb(0 0 0 / 4.9%) 15.5%,
		rgb(0 0 0 / 10.4%) 22.5%,
		rgb(0 0 0 / 45%) 47.1%,
		rgb(0 0 0 / 55%) 52.9%,
		rgb(0 0 0 / 89.6%) 77.5%,
		rgb(0 0 0 / 95.1%) 91.9%,
		rgb(0 0 0 / 100%) 100%
	);
}

.newButton {
	position: relative;
	display: block;
	padding: 6px 12px;
	border-radius: 999px;
	width: max-content;
	margin: auto;
	background: var(--MI_THEME-accent);
	color: var(--MI_THEME-fgOnAccent);
	font-size: 90%;

	&:hover {
		background: hsl(from var(--MI_THEME-accent) h s calc(l + 5));
	}

	&:active {
		background: hsl(from var(--MI_THEME-accent) h s calc(l - 5));
	}
}

.date {
	display: flex;
	font-size: 85%;
	align-items: center;
	justify-content: center;
	gap: 1em;
	padding: 8px 8px;
	margin: 0 auto;
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}

.ad {
	padding: 8px;
	background-size: auto auto;
	background-image: repeating-linear-gradient(45deg, transparent, transparent 8px, var(--MI_THEME-bg) 8px, var(--MI_THEME-bg) 14px);
	border-bottom: solid 0.5px var(--MI_THEME-divider);

	&:empty {
		display: none;
	}
}

.more {
	display: block;
	width: 100%;
	box-sizing: border-box;
	padding: 16px;
	background: var(--MI_THEME-panel);
}
</style>
