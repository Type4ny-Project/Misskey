/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computed, onUnmounted, ref, shallowRef } from 'vue';
import type { Ref } from 'vue';
import type { TimelineHistory } from '@/utility/timeline-history.js';
import type { FetchNewerHistoryResult, IPaginator } from '@/utility/paginator.js';
import { getPrefetchMargin, PREFETCH_THRESHOLD, shouldPrefetchNewerHistory } from '@/utility/timeline-window.js';
import { MIN_OVERSCAN_ITEMS } from '@/composables/use-virtual-list.js';

// scrollend が無い環境でのスクロール終了の判定と、反映できなかった取得の再試行に使う
const SETTLE_DELAY = 120;

type Plan = { type: 'newer' } | { type: 'older' } | { type: 'jump'; id: string };

/**
 * 仮行 (本文を切り離した履歴) が表示範囲に近づいたときの再取得を管理する。
 * 表示上のindexは newer, items, older を順に連結したもの。
 */
export function useTimelineHistory(options: {
	history: TimelineHistory;
	paginator: Pick<IPaginator, 'items' | 'fetchingOlder' | 'fetchingNewerHistory' | 'fetchOlderFailed' | 'hasNewerHistory' | 'fetchOlder' | 'fetchNewerHistory' | 'fetchHistoryAt'>;
	displayItems: Readonly<Ref<readonly { id: string }[]>>;
	rows: Readonly<Ref<readonly { index: number }[]>>;
	visibleRange: Readonly<Ref<{ start: number; end: number }>>;
	/** false のときは load() を呼ぶまで取得しない */
	auto: boolean;
	canRun: () => boolean;
	/** true の間は自動取得を始めない。false に戻ったら evaluate() を呼ぶこと */
	isDraggingScrollbar?: () => boolean;
	/** 取得結果を反映する直前に呼び、スクロール位置を保持する */
	keepAnchor: () => void;
}) {
	const { history, paginator, displayItems, rows, visibleRange } = options;

	const failed = ref(false);
	const adjacentRunning = ref(false);
	const jump = shallowRef<{ id: string; controller: AbortController } | null>(null);
	let timer: number | null = null;
	let scrolling = false;
	const hasScrollEnd = 'onscrollend' in window;
	// 先頭への移動で最新の取得に失敗したときの再試行
	let retryLatest: (() => void) | null = null;
	// reset() より前に始めた取得の結果を無視する
	let epoch = 0;

	function clearTimer() {
		if (timer != null) {
			window.clearTimeout(timer);
			timer = null;
		}
	}

	function isNearViewport(id: string): boolean {
		const index = displayItems.value.findIndex(x => x.id === id);
		const { start, end } = visibleRange.value;
		return index !== -1 && index >= start - PREFETCH_THRESHOLD && index < end + PREFETCH_THRESHOLD;
	}

	function isInHistory(id: string): boolean {
		return history.newer.value.some(x => x.id === id) || history.older.value.some(x => x.id === id);
	}

	function jumpTo(from: number, to: number): Plan {
		return { type: 'jump', id: displayItems.value[Math.floor((from + to - 1) / 2)].id };
	}

	// 読み込み済みの範囲から PREFETCH_THRESHOLD 件より離れた位置は、隣接ページではなく直接取得する
	function plan(): Plan | null {
		const currentRows = rows.value;
		if (currentRows.length === 0) return null;
		const newerCount = history.newer.value.length;
		const itemCount = paginator.items.value.length;
		const olderStart = newerCount + itemCount;
		const { start, end } = visibleRange.value;

		if (end > start) {
			if (newerCount > 0 && start < newerCount - PREFETCH_THRESHOLD) return jumpTo(start, Math.min(end, newerCount));
			if (history.older.value.length > 0 && end > olderStart + PREFETCH_THRESHOLD) return jumpTo(Math.max(start, olderStart), end);
		}

		// 本体が少ないときは、オーバースキャンを含む描画範囲ではなく実際の表示範囲で判断する
		const margin = getPrefetchMargin(itemCount);
		const useVisible = margin < PREFETCH_THRESHOLD && end > start;
		const first = useVisible ? start : currentRows[0].index;
		const last = useVisible ? end : currentRows[currentRows.length - 1].index + 1;

		if (shouldPrefetchNewerHistory(first - newerCount, newerCount > 0 || paginator.hasNewerHistory.value, margin)) {
			if (paginator.hasNewerHistory.value) return { type: 'newer' };
			return { type: 'jump', id: history.newer.value[newerCount - 1].id };
		}
		if (history.older.value.length === 0) return null;
		// 先頭にいる間は新着のたびに末尾が切り離されるため、仮行が表示範囲の近くに来るまで読み戻さない
		const atTop = newerCount === 0 && !paginator.hasNewerHistory.value && start === 0;
		const needsOlder = atTop
			? end + MIN_OVERSCAN_ITEMS > itemCount
			: olderStart - last <= margin;
		return needsOlder ? { type: 'older' } : null;
	}

	function progress(): string {
		return `${history.newer.value.length}:${paginator.items.value.length}:${history.older.value.length}:${paginator.hasNewerHistory.value}`;
	}

	function evaluateLater() {
		clearTimer();
		timer = window.setTimeout(() => {
			timer = null;
			if (!hasScrollEnd) scrolling = false;
			evaluate();
		}, SETTLE_DELAY);
	}

	async function runAdjacent(type: 'newer' | 'older') {
		if (adjacentRunning.value || paginator.fetchingOlder.value || paginator.fetchingNewerHistory.value) return;
		const startedEpoch = epoch;
		const before = progress();
		adjacentRunning.value = true;
		let result: FetchNewerHistoryResult = 'ok';
		let discarded = false;
		// 離れた位置へ移った後の遅い応答は、移動先の直接取得を妨げないよう捨てる
		const beforeApply = () => {
			discarded = startedEpoch !== epoch || !options.canRun() || plan()?.type === 'jump';
			return !discarded;
		};
		try {
			if (type === 'newer') {
				result = await paginator.fetchNewerHistory({
					beforeApply: () => {
						if (!beforeApply()) return false;
						options.keepAnchor();
						return true;
					},
				});
			} else {
				await paginator.fetchOlder({ beforeApply });
				if (discarded) result = 'cancelled';
				else if (paginator.fetchOlderFailed.value) result = 'failed';
			}
		} catch {
			result = 'failed';
		}
		if (startedEpoch !== epoch) return;
		adjacentRunning.value = false;

		if (result === 'stale' || result === 'cancelled') {
			if (options.auto) evaluateLater();
		} else if (result === 'failed' || progress() === before) {
			// 何も進まない結果を自動で繰り返さない。取得中に必要なページが変わっていた場合は、移動先の取得を止めない
			if (plan()?.type === type) failed.value = true;
			else evaluate();
		} else {
			evaluate();
		}
	}

	async function runJump(id: string) {
		jump.value?.controller.abort();
		const current = { id, controller: new AbortController() };
		const { signal } = current.controller;
		jump.value = current;
		let result: FetchNewerHistoryResult;
		try {
			result = await paginator.fetchHistoryAt(id, {
				signal,
				beforeApply: () => {
					if (signal.aborted || !options.canRun() || !isNearViewport(id)) return false;
					options.keepAnchor();
					return true;
				},
			});
		} catch {
			result = 'failed';
		}
		if (jump.value !== current) return;
		jump.value = null;

		if (result === 'stale' || result === 'cancelled') {
			if (options.auto) evaluateLater();
		} else if (result === 'failed' || isInHistory(id)) {
			failed.value = true;
		} else {
			evaluate();
		}
	}

	function abortJump() {
		jump.value?.controller.abort();
		jump.value = null;
	}

	function cancel() {
		clearTimer();
		scrolling = false;
		abortJump();
	}

	function reset() {
		epoch++;
		cancel();
		retryLatest = null;
		failed.value = false;
		adjacentRunning.value = false;
	}

	/** 表示範囲や読み込み状態が変わったときに呼ぶ */
	function evaluate() {
		if (!options.canRun()) {
			cancel();
			return;
		}
		if (failed.value) return;
		if (jump.value != null) {
			if (isNearViewport(jump.value.id)) return;
			abortJump();
		}
		if (!options.auto || options.isDraggingScrollbar?.()) return;

		const next = plan();
		if (next == null) return;
		// 隣接ページはすぐ先読みする。離れた位置の直接取得は、通過するだけの位置を避けてスクロール終了を待つ
		if (next.type !== 'jump') void runAdjacent(next.type);
		else if (!scrolling) void runJump(next.id);
	}

	/** スクロールするたびに、表示範囲の更新より先に呼ぶ */
	function onScroll() {
		scrolling = true;
		if (!hasScrollEnd) evaluateLater();
	}

	function onScrollEnd() {
		scrolling = false;
		evaluate();
	}

	/** 手動の読み込み・再試行 */
	function load() {
		if (!options.canRun()) return;
		const retry = retryLatest;
		retryLatest = null;
		failed.value = false;
		clearTimer();
		// 最新の取得をやり直すのは、失敗後に戻された位置 (新しい側の仮行との境界) を見ている間だけ
		const { start, end } = visibleRange.value;
		const newerCount = history.newer.value.length;
		if (retry != null && start < newerCount && end > newerCount) {
			retry();
			return;
		}
		const next = plan();
		if (next == null) return;
		if (next.type === 'jump') void runJump(next.id);
		else void runAdjacent(next.type);
	}

	function fail(retry?: () => void) {
		retryLatest = retry ?? null;
		failed.value = true;
	}

	/** 仮行が見えているときの状態。見えていなければ null */
	const state = computed<'loading' | 'manual' | 'failed' | null>(() => {
		const newerCount = history.newer.value.length;
		const olderCount = history.older.value.length;
		if (newerCount === 0 && olderCount === 0) return null;
		const { start, end } = visibleRange.value;
		if (end <= start || (start >= newerCount && end <= newerCount + paginator.items.value.length)) return null;
		if (failed.value) return 'failed';
		if (adjacentRunning.value || jump.value != null) return 'loading';
		return options.auto ? 'loading' : 'manual';
	});

	onUnmounted(reset);

	return {
		state,
		evaluate,
		onScroll,
		onScrollEnd,
		load,
		fail,
		cancel,
		reset,
		isJumping: () => jump.value != null,
	};
}
