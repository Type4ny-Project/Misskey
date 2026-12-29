/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
import { getScrollContainer } from '@@/js/scroll.js';
import type { ComputedRef, Ref } from 'vue';
import { computeOffsets, computeRange, findFirstItemEndingAfter } from '@/utility/virtual-list.js';

const DEFAULT_ESTIMATED_ITEM_HEIGHT = 200;
const INITIAL_RENDER_COUNT = 10;
const MIN_OVERSCAN = 800;

export type VirtualListRow<T> = {
	item: T;
	index: number;
};

/**
 * 可変高さのアイテムを持つリストを、表示範囲付近だけ描画する。
 *
 * - スクロールコンテナはリスト要素の祖先 (なければ window) を使う
 * - 描画範囲外のアイテムは上下の padding で高さを確保する
 * - 各行は listEl の直接の子要素として `data-virtual-id` 属性を付けて描画すること
 * - 表示範囲より上のアイテムの高さが変わったり、上にアイテムが増減したときは、
 *   表示中のアイテムが動かないようにスクロール位置を補正する。
 *   ただしリスト先頭が見えている場合は補正しない (新着を先頭に表示するため)
 */
export function useVirtualList<T extends { id: string }>(options: {
	items: Readonly<Ref<readonly T[]>>;
	listEl: Readonly<Ref<HTMLElement | null>>;
	enabled: boolean;
	estimatedItemHeight?: number;
	/**
	 * リスト先頭が見えているときに先頭へアイテムが追加されたら、追加されたアイテムをフェードインさせ、既存のアイテムを滑らかに下げる
	 */
	animatePrepend?: boolean;
}): {
	rows: ComputedRef<VirtualListRow<T>[]>;
	paddingTop: ComputedRef<number>;
	paddingBottom: ComputedRef<number>;
	forgetAnchor: () => void;
} {
	const { items, listEl, enabled } = options;
	const estimatedItemHeight = options.estimatedItemHeight ?? DEFAULT_ESTIMATED_ITEM_HEIGHT;

	// shallowRef + triggerRef で更新される配列でも再計算されるように、毎回新しい配列を返す
	const ids = computed(() => items.value.map(x => x.id));

	if (!enabled) {
		return {
			rows: computed(() => items.value.map((item, index) => ({ item, index }))),
			paddingTop: computed(() => 0),
			paddingBottom: computed(() => 0),
			forgetAnchor: () => {},
		};
	}

	const heights = new Map<string, number>();
	const heightsVersion = ref(0);
	const start = ref(0);
	const end = ref(INITIAL_RENDER_COUNT);

	const offsets = computed(() => {
		// eslint-disable-next-line @typescript-eslint/no-unused-expressions
		heightsVersion.value;
		return computeOffsets(ids.value, heights, estimatedItemHeight);
	});

	const rows = computed(() => {
		const all = items.value;
		const s = Math.min(start.value, all.length);
		const e = Math.min(end.value, all.length);
		const result: VirtualListRow<T>[] = [];
		for (let i = s; i < e; i++) {
			result.push({ item: all[i], index: i });
		}
		return result;
	});

	const paddingTop = computed(() => offsets.value[Math.min(start.value, ids.value.length)]);
	const paddingBottom = computed(() => {
		const o = offsets.value;
		const total = o[o.length - 1];
		return total - o[Math.min(end.value, ids.value.length)];
	});

	// 表示範囲の先頭にあるアイテムと、そのビューポート上端からの距離
	let anchor: { id: string; index: number; relTop: number; } | null = null;

	const scrollContainer = shallowRef<HTMLElement | null>(null);
	let listening = false;

	function isVisible(): boolean {
		const el = listEl.value;
		// KeepAlive で非表示になっているときなどは計測しない
		return el != null && el.isConnected && el.getClientRects().length > 0;
	}

	/**
	 * リスト先頭を 0 とした座標系での、ビューポートの上端と高さ
	 */
	function getViewport(el: HTMLElement): { top: number; height: number; } {
		const listTop = el.getBoundingClientRect().top;
		const container = scrollContainer.value;
		if (container != null) {
			const rect = container.getBoundingClientRect();
			return { top: rect.top + container.clientTop - listTop, height: container.clientHeight };
		}
		return { top: -listTop, height: window.innerHeight };
	}

	function scrollBy(delta: number) {
		const container = scrollContainer.value;
		if (container != null) {
			container.scrollBy({ top: delta, behavior: 'instant' });
		} else {
			window.scrollBy({ top: delta, behavior: 'instant' });
		}
	}

	function captureAnchor(viewportTop: number) {
		if (viewportTop <= 0) {
			anchor = null;
			return;
		}
		const index = findFirstItemEndingAfter(offsets.value, viewportTop);
		if (index >= ids.value.length) {
			anchor = null;
			return;
		}
		anchor = {
			id: ids.value[index],
			index,
			relTop: offsets.value[index] - viewportTop,
		};
	}

	function restoreAnchor() {
		const el = listEl.value;
		if (anchor == null || el == null) return;
		const index = ids.value.indexOf(anchor.id);
		if (index === -1) {
			anchor = null;
			return;
		}
		const viewportTop = getViewport(el).top;
		// 先頭にスクロールされた (または先頭へ戻ろうとしている) ときは補正しない
		if (viewportTop <= 0) return;
		const delta = (offsets.value[index] - viewportTop) - anchor.relTop;
		if (Math.abs(delta) >= 1) {
			scrollBy(delta);
		}
	}

	function updateRange() {
		const el = listEl.value;
		if (el == null || !isVisible()) return;

		const viewport = getViewport(el);
		const overscan = Math.max(viewport.height, MIN_OVERSCAN);
		const range = computeRange(offsets.value, viewport.top - overscan, viewport.top + viewport.height + overscan);
		if (range.start !== start.value) start.value = range.start;
		if (range.end !== end.value) end.value = range.end;

		captureAnchor(viewport.top);
	}

	function setHeight(row: HTMLElement, height: number): boolean {
		const id = row.dataset.virtualId;
		if (id == null || heights.get(id) === height) return false;
		heights.set(id, height);
		return true;
	}

	function onHeightsChanged() {
		heightsVersion.value++;
		restoreAnchor();
		updateRange();
	}

	// リアクションの増減、CWや長文の展開、画像の読み込みなどによる高さの変化を拾う
	const resizeObserver = new ResizeObserver((entries) => {
		if (!isVisible()) return;

		let changed = false;
		for (const entry of entries) {
			const target = entry.target as HTMLElement;
			if (!target.isConnected) continue;
			// 古いSafariは borderBoxSize に対応していない
			const borderBoxSize = entry.borderBoxSize as readonly ResizeObserverSize[] | undefined;
			const height = borderBoxSize != null && borderBoxSize.length > 0 ? borderBoxSize[0].blockSize : target.getBoundingClientRect().height;
			if (setHeight(target, height)) changed = true;
		}

		if (changed) onHeightsChanged();
	});

	const observedRows = new Set<HTMLElement>();
	// observe 待ちの行
	const pendingRows = new Set<HTMLElement>();
	let observeRafId: number | null = null;

	function observePendingRows() {
		observeRafId = null;
		for (const row of pendingRows) {
			if (row.isConnected) {
				resizeObserver.observe(row);
				observedRows.add(row);
			}
		}
		pendingRows.clear();
	}

	function syncObservedRows() {
		const el = listEl.value;
		const current = new Set<HTMLElement>(el != null ? el.querySelectorAll<HTMLElement>(':scope > [data-virtual-id]') : []);
		for (const row of observedRows) {
			if (!current.has(row)) {
				resizeObserver.unobserve(row);
				observedRows.delete(row);
			}
		}
		for (const row of pendingRows) {
			if (!current.has(row)) pendingRows.delete(row);
		}

		const added: HTMLElement[] = [];
		for (const row of current) {
			if (!observedRows.has(row) && !pendingRows.has(row)) {
				pendingRows.add(row);
				added.push(row);
			}
		}

		// ResizeObserver のコールバック内での再描画から observe すると
		// "ResizeObserver loop completed with undelivered notifications" になるため、observe は次のフレームで行う
		if (pendingRows.size > 0 && observeRafId == null) {
			observeRafId = window.requestAnimationFrame(observePendingRows);
		}

		// ResizeObserver の通知を待つと、描画範囲の更新で増えた行の計測が次のフレームになり一瞬ずれるため、
		// 新しく描画された行はここで計測して描画前に補正する
		if (added.length > 0 && isVisible()) {
			let changed = false;
			for (const row of added) {
				if (setHeight(row, row.getBoundingClientRect().height)) changed = true;
			}
			if (changed) onHeightsChanged();
		}
	}

	function onScroll() {
		updateRange();
	}

	function addListeners() {
		if (listening) return;
		listening = true;
		(scrollContainer.value ?? window).addEventListener('scroll', onScroll, { passive: true });
		window.addEventListener('resize', onScroll, { passive: true });
	}

	function removeListeners() {
		if (!listening) return;
		listening = false;
		(scrollContainer.value ?? window).removeEventListener('scroll', onScroll);
		window.removeEventListener('resize', onScroll);
	}

	// ミュート解除などで行のコンポーネントのルート要素が置き換わると items が変わらないまま行の要素が変わるため、
	// listEl の直接の子の入れ替わりを監視して計測対象を同期し直す
	const mutationObserver = new MutationObserver(() => {
		syncObservedRows();
	});

	watch(listEl, (el) => {
		mutationObserver.disconnect();
		if (el != null) {
			if (!listening) {
				scrollContainer.value = getScrollContainer(el);
				addListeners();
			}
			mutationObserver.observe(el, { childList: true });
			syncObservedRows();
			updateRange();
		} else {
			syncObservedRows();
		}
	}, { immediate: true, flush: 'post' });

	// 先頭に追加されたアイテムの数 (アニメーション待ち)
	let pendingPrependCount = 0;

	// アイテムが増減したら、描画前に描画範囲をアンカーに合わせてずらしておく
	watch(ids, (newIds, oldIds) => {
		// アンカーが無い (= 先頭が見えている) ときに先頭へ追加された場合だけアニメーションする
		const el = listEl.value;
		if (options.animatePrepend && anchor == null && el != null && oldIds.length > 0 && newIds[0] !== oldIds[0] && isVisible() && getViewport(el).top <= 0) {
			const index = newIds.indexOf(oldIds[0]);
			pendingPrependCount = index > 0 ? index : 0;
		} else {
			pendingPrependCount = 0;
		}

		const idSet = new Set(newIds);
		for (const id of heights.keys()) {
			if (!idSet.has(id)) heights.delete(id);
		}

		if (anchor != null) {
			const index = newIds.indexOf(anchor.id);
			if (index === -1) {
				anchor = null;
			} else {
				const shift = index - anchor.index;
				if (shift !== 0) {
					start.value = Math.max(0, start.value + shift);
					end.value = Math.max(start.value + 1, end.value + shift);
					anchor.index = index;
				}
			}
		}

		if (start.value >= newIds.length) {
			start.value = Math.max(0, newIds.length - INITIAL_RENDER_COUNT);
			end.value = newIds.length;
		}
	}, { flush: 'pre' });

	watch(rows, () => {
		syncObservedRows();
	}, { flush: 'post' });

	watch(ids, () => {
		restoreAnchor();
		updateRange();

		if (pendingPrependCount > 0) {
			playPrependAnimation(pendingPrependCount);
			pendingPrependCount = 0;
		}
	}, { flush: 'post' });

	/**
	 * TransitionGroup は描画範囲の変化でも行の出入りをアニメーションしてしまうため使わず、
	 * 先頭への追加時だけ同じ動き (追加: フェードイン、既存: 移動) を Web Animations API で再現する
	 */
	function playPrependAnimation(count: number) {
		const el = listEl.value;
		if (el == null || !isVisible()) return;

		const addedHeight = offsets.value[Math.min(count, ids.value.length)];
		const addedIds = new Set(ids.value.slice(0, count));
		const container = scrollContainer.value;
		const viewportBottom = container != null ? container.getBoundingClientRect().bottom : window.innerHeight;
		const timing: KeyframeAnimationOptions = { duration: 700, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' };

		for (const row of el.querySelectorAll<HTMLElement>(':scope > [data-virtual-id]')) {
			// アニメーション開始時点で画面より下にある行は動かしても見えないので省く
			if (row.getBoundingClientRect().top - addedHeight > viewportBottom) break;
			const id = row.dataset.virtualId;
			if (id != null && addedIds.has(id)) {
				const height = heights.get(id) ?? estimatedItemHeight;
				row.animate([
					{ opacity: 0, transform: `translateY(${-Math.min(64, height)}px)` },
					{ opacity: 1, transform: 'none' },
				], timing);
			} else if (addedHeight > 0) {
				row.animate([
					{ transform: `translateY(${-addedHeight}px)` },
					{ transform: 'none' },
				], timing);
			}
		}
	}

	function forgetAnchor() {
		anchor = null;
	}

	onUnmounted(() => {
		removeListeners();
		if (observeRafId != null) window.cancelAnimationFrame(observeRafId);
		mutationObserver.disconnect();
		resizeObserver.disconnect();
		observedRows.clear();
		pendingRows.clear();
	});

	return {
		rows,
		paddingTop,
		paddingBottom,
		forgetAnchor,
	};
}
