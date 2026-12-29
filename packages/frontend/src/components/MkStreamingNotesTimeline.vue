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

	<div v-else-if="displayItems.length === 0" key="_empty_">
		<slot name="empty"><MkResult type="empty" :text="i18n.ts.noNotes"/></slot>
	</div>

	<div v-else ref="rootEl">
		<!-- 仮行が無いまま新しい側が切り離されている場合 (削除などで仮行が空になった場合) の導線 -->
		<div v-if="paginator.hasNewerHistory.value && timelineHistory?.newer.value.length === 0" :class="$style.history">
			<button class="_button" :class="$style.more" :disabled="paginator.fetchingNewerHistory.value" @click="historyLoader?.load()">
				<MkLoading v-if="paginator.fetchingNewerHistory.value" :em="true"/>
				<template v-else>{{ i18n.ts.loadMore }}</template>
			</button>
		</div>
		<!-- 高さを変えると読んでいる位置がずれるため、高さ0のstickyに重ねて表示する -->
		<div v-if="historyLoader?.state.value != null" :class="$style.historyStatus">
			<div :class="$style.historyStatusContent">
				<MkLoading v-if="historyLoader.state.value === 'loading'" :em="true" role="status" :aria-label="i18n.ts.loading"/>
				<button v-else-if="historyLoader.state.value === 'manual'" class="_button" :class="$style.historyButton" @click="historyLoader.load()">{{ i18n.ts.loadMore }}</button>
				<template v-else>
					<span :class="$style.historyError" role="status">{{ i18n.ts.cannotLoad }}</span>
					<button class="_button" :class="$style.historyButton" @click="historyLoader.load()">{{ i18n.ts.retry }}</button>
					<button class="_button" :class="$style.historyButton" @click="reloadToNewest()">{{ i18n.ts.reload }}</button>
				</template>
			</div>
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
				<div v-if="'placeholder' in note" :class="$style.placeholder" :style="{ height: `${virtualList.getItemHeight(note.id)}px` }" aria-hidden="true"></div>
				<div v-else-if="i > 0 && isSeparatorNeeded(displayItems[i -1].createdAt, note.createdAt)" :data-scroll-anchor="note.id" :data-virtual-id="useVirtualScroll ? note.id : undefined">
					<div :class="$style.date">
						<span><i class="ti ti-chevron-up"></i> {{ getSeparatorInfo(displayItems[i -1].createdAt, note.createdAt)?.prevText }}</span>
						<span style="height: 1em; width: 1px; background: var(--MI_THEME-divider);"></span>
						<span>{{ getSeparatorInfo(displayItems[i -1].createdAt, note.createdAt)?.nextText }} <i class="ti ti-chevron-down"></i></span>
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
		<!-- 古い側の仮行がある間も、高さを保つためにボタンの場所は残す。
			v-appear は交差の変化でしか呼ばれないため、仮行が無くなったら作り直す -->
		<button
			v-show="paginator.canFetchOlder.value"
			:key="hasOlderPlaceholders ? '_more_hidden_' : '_more_'"
			v-appear="prefer.s.enableInfiniteScroll ? onAppearOlder : null"
			:disabled="hasOlderPlaceholders || paginator.fetchingOlder.value"
			:style="hasOlderPlaceholders ? { visibility: 'hidden' } : undefined"
			class="_button"
			:class="$style.more"
			@click="paginator.fetchOlder()"
		>
			<div v-if="!paginator.fetchingOlder.value">{{ i18n.ts.loadMore }}</div>
			<MkLoading v-else :inline="true"/>
		</button>
	</div>
</component>
</template>

<script lang="ts" setup>
import { computed, watch, onUnmounted, onDeactivated, provide, useTemplateRef, TransitionGroup, onMounted, markRaw, nextTick } from 'vue';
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
import { i18n } from '@/i18n.js';
import { DI } from '@/di.js';
import { useGlobalEvent } from '@/events.js';
import { isSeparatorNeeded, getSeparatorInfo } from '@/utility/timeline-date-separate.js';
import { Paginator } from '@/utility/paginator.js';
import { MIN_OVERSCAN_ITEMS, useVirtualList } from '@/composables/use-virtual-list.js';
import { useTimelineHistory } from '@/composables/use-timeline-history.js';
import { provideTimelineImagePreload } from '@/composables/use-lazy-image.js';
import { useScrollTopSuppression } from '@/composables/use-scroll-top-suppression.js';
import type { ScrollTopOperation } from '@/composables/use-scroll-top-suppression.js';
import { NoteStateStore } from '@/utility/note-state-store.js';
import { getNewerTrimCount, getOlderTrimCount } from '@/utility/timeline-window.js';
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
		releaseHeightLock?.();
		historyLoader?.cancel();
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

// 切り離したノートは仮行として並べ、スクロールバーの位置と長さを保つ
const timelineHistory = useVirtualScroll ? paginator.enableTimelineHistory() : null;
const displayItems = timelineHistory == null ? paginator.items : computed(() => [
	...timelineHistory.newer.value,
	...paginator.items.value,
	...timelineHistory.older.value,
]);

const virtualList = useVirtualList({
	items: displayItems,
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

function onScrollContainerScrollEnd(ev: Event) {
	if (ev.target === scrollContainer) historyLoader?.onScrollEnd();
}

function onScrollContainerScroll(ev: Event) {
	// 仮想スクロールでは capture で登録するので、子要素のスクロールは無視する
	if (ev.target !== scrollContainer) return;
	historyLoader?.onScroll();
	const el = rootEl.value;
	if (scrollContainer == null || el == null || !el.isConnected || !scrollContainer.isConnected) return;
	if (isTop()) paginator.releaseQueue();
}

// 縦スクロールバーを掴んでいる間に全体の高さが変わると、ブラウザがつまみの位置に追従できなくなるため高さを固定する
function onScrollContainerPointerDown(ev: PointerEvent) {
	const container = scrollContainer;
	const el = rootEl.value;
	if (container == null || el == null || ev.target !== container || ev.button !== 0 || ev.pointerType === 'touch') return;

	// 幅を取らないオーバーレイバーは判定できないので固定しない
	const style = window.getComputedStyle(container);
	const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0;
	const borderRight = Number.parseFloat(style.borderRightWidth) || 0;
	const barWidth = container.offsetWidth - container.clientWidth - borderLeft - borderRight;
	if (barWidth < 1) return;
	const rect = container.getBoundingClientRect();
	const barLeft = container.clientLeft - borderLeft >= 1 ? rect.left + borderLeft : rect.right - borderRight - barWidth;
	const y = ev.clientY - rect.top - container.clientTop;
	if (ev.clientX < barLeft || ev.clientX >= barLeft + barWidth || y < 0 || y >= container.clientHeight) return;

	releaseHeightLock?.();
	const { height, overflow } = el.style;
	el.style.height = `${el.getBoundingClientRect().height}px`;
	el.style.overflow = 'clip'; // hidden と違い、中の sticky が効き続ける

	const listeners = new AbortController();
	releaseHeightLock = () => {
		releaseHeightLock = null;
		listeners.abort();
		el.style.height = height;
		el.style.overflow = overflow;
	};
	// 掴んでいる間は取得を止めているので、離した位置を一度評価する。scrollend が来ないこともあるため終了として扱う
	const onRelease = () => {
		releaseHeightLock?.();
		historyLoader?.onScrollEnd();
	};
	// pointerdown は、離した通知を取りこぼした場合の保険
	for (const type of ['pointerup', 'pointercancel', 'mouseup', 'pointerdown']) {
		window.addEventListener(type, onRelease, { capture: true, signal: listeners.signal });
	}
	window.addEventListener('blur', onRelease, { signal: listeners.signal }); // capture にすると子要素の blur も拾ってしまう
}

const rootEl = useTemplateRef('rootEl');
watch(rootEl, (el) => {
	if (el && scrollContainer == null) {
		scrollContainer = getScrollContainer(el);
		if (scrollContainer == null) return;
		scrollContainer.addEventListener('scroll', onScrollContainerScroll, { capture: useVirtualScroll, passive: true }); // ほんとはscrollendにしたいけどiosが非対応
		// 仮想スクロールでは、表示範囲の更新より先にスクロール中と知らせるため capture にする
		if (useVirtualScroll) {
			scrollContainer.addEventListener('scrollend', onScrollContainerScrollEnd, { passive: true });
			scrollContainer.addEventListener('pointerdown', onScrollContainerPointerDown, { passive: true });
		}
	}
}, { immediate: true });

onUnmounted(() => {
	if (scrollContainer) {
		scrollContainer.removeEventListener('scroll', onScrollContainerScroll, useVirtualScroll);
		scrollContainer.removeEventListener('scrollend', onScrollContainerScrollEnd);
		scrollContainer.removeEventListener('pointerdown', onScrollContainerPointerDown);
	}
	releaseHeightLock?.();
});

function isListVisible(): boolean {
	const el = listEl.value;
	return el != null && el.isConnected && el.getClientRects().length > 0 && window.document.visibilityState !== 'hidden';
}

// 縦スクロールバーを掴んでいる間だけ設定する
let releaseHeightLock: (() => void) | null = null;

const historyLoader = timelineHistory == null ? null : useTimelineHistory({
	history: timelineHistory,
	paginator,
	displayItems,
	rows: virtualList.rows,
	visibleRange: virtualList.visibleRange,
	auto: prefer.s.enableInfiniteScroll,
	canRun: () => !scrollTopSuppression.isActive() && !paginator.fetching.value && isListVisible(),
	isDraggingScrollbar: () => releaseHeightLock != null,
	keepAnchor: virtualList.keepAnchorForPrepend,
});

const hasOlderPlaceholders = computed(() => (timelineHistory?.older.value.length ?? 0) > 0);

// v-appear は mounted 時の関数を使い続けるため、条件は呼び出しのたびに確認する
function onAppearOlder() {
	if (timelineHistory != null) {
		// 古い側の仮行があるときは、表示範囲に応じた再取得に任せる
		if (hasOlderPlaceholders.value) return;
		// 先頭への移動中や直接取得中に末端を読み込まない。失敗後はボタン操作まで再試行しない
		if (scrollTopSuppression.isActive() || historyLoader?.isJumping() || paginator.fetchOlderFailed.value) return;
	}
	paginator.fetchOlder();
}

function maintainWindow() {
	if (historyLoader == null || timelineHistory == null) return;
	if (scrollTopSuppression.isActive()) {
		historyLoader.cancel();
		return;
	}

	const rows = virtualList.rows.value;
	if (rows.length === 0) return;

	// 仮行を除いた、本体の items 上の描画範囲
	const newerCount = timelineHistory.newer.value.length;
	const visibleStart = rows[0].index - newerCount;
	const visibleEnd = rows[rows.length - 1].index + 1 - newerCount;
	const itemCount = paginator.items.value.length;

	const newerTrimCount = getNewerTrimCount(itemCount, visibleStart);
	const olderTrimCount = getOlderTrimCount(itemCount, visibleEnd);
	if ((newerTrimCount > 0 || olderTrimCount > 0) && !historyLoader.isJumping()) {
		if (!isListVisible()) return;
		if (newerTrimCount > 0 && paginator.trimNewer(newerTrimCount) > 0) return;
		if (olderTrimCount > 0 && paginator.trimOlder(olderTrimCount) > 0) return;
	}

	historyLoader.evaluate();
}

async function scrollToTop(container: HTMLElement) {
	const existing = scrollTopSuppression.current();
	if (existing?.isActive() && existing.container === container) {
		// 同じ先頭移動の連打・再選択は進行中の移動とリクエストを再利用する
		existing.restart();
		return;
	}
	clearDeferredSound();
	historyLoader?.cancel();

	const operation = scrollTopSuppression.begin(container, () => {
		if (!scrollTopSuppression.isActive() && isListVisible()) maintainWindow();
	});
	virtualList.beginScrollToTop(timelineHistory?.newer.value.length ?? 0, operation.signal);
	const refresh = paginator.hasNewerHistory.value
		? paginator.refreshNewest({
			signal: operation.signal,
			beforeApply: async () => {
				const reached = await operation.arrival;
				if (!reached || !operation.isActive() || !operation.isAtTop()) return false;
				if (!isListVisible()) return false;
				virtualList.forgetAnchor();
				adInsertionCounter = 0;
				historyLoader?.reset();
				return true;
			},
		})
		: Promise.resolve(null);
	const [result] = await Promise.all([refresh, operation.arrival]);
	if (!operation.isActive()) return;
	operation.cancel();
	if (result === 'failed' && paginator.hasNewerHistory.value) historyLoader?.fail(releaseQueue);
	if (isListVisible()) maintainWindow();
}

if (useVirtualScroll) {
	useGlobalEvent('scrollToTop', (container) => {
		if (container !== scrollContainer || !isListVisible() || paginator.fetching.value) return;
		void scrollToTop(container);
	});

	watch(
		[virtualList.rows, virtualList.visibleRange, paginator.fetchingOlder, paginator.hasNewerHistory],
		maintainWindow,
		{ flush: 'post' },
	);

	// 履歴の復元が先頭への到着より遅いと、スクロールイベントだけではキューが残り、次の新着が追い越してしまう。
	watch(paginator.hasNewerHistory, async (hasNewerHistory) => {
		if (hasNewerHistory || paginator.queuedAheadItemsCount.value === 0) return;
		// ページを差し替え、読んでいた位置を復元してから先頭かを判定する
		await nextTick();
		if (paginator.hasNewerHistory.value || scrollTopSuppression.isActive() || !isListVisible() || !isTop()) return;
		virtualList.forgetAnchor();
		paginator.releaseQueue();
	});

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
				if (row.index >= start && row.index < end && !('placeholder' in row.item)) ids.add(row.item.id);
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
		releaseHeightLock?.();
		scrollTopSuppression.cancel();
		historyLoader?.cancel();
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
	historyLoader?.reset();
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

.historyStatus {
	position: sticky;
	top: calc(var(--MI-stickyTop, 0px) + 56px); // 新着ボタンと重ねない
	z-index: 999;
	height: 0;
	overflow-anchor: none;
}

.historyStatusContent {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: center;
	gap: 8px;
	pointer-events: none;
}

.historyError {
	background: var(--MI_THEME-panel);
	color: var(--MI_THEME-error);
	font-size: 90%;
}

.historyButton {
	pointer-events: auto;
	padding: 6px 12px;
	border-radius: 999px;
	background: var(--MI_THEME-panel);
	box-shadow: 0 2px 8px var(--MI_THEME-shadow);
	font-size: 90%;
}

.placeholder {
	position: relative;
	box-sizing: border-box;
	overflow: hidden;
	border-bottom: solid 0.5px var(--MI_THEME-divider);

	// アイコンと本文の位置だけを薄く示す
	&::before, &::after {
		content: '';
		position: absolute;
		top: 24px;
		background: var(--MI_THEME-fg);
		opacity: 0.07;
	}

	&::before {
		left: 24px;
		width: 46px;
		height: 46px;
		border-radius: 100%;
	}

	&::after {
		left: 84px;
		width: 40%;
		height: 12px;
		border-radius: 6px;
	}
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
