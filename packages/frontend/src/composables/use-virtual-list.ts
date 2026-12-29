/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computed, inject, nextTick, onActivated, onDeactivated, onUnmounted, ref, shallowRef, watch } from 'vue';
import { getScrollContainer } from '@@/js/scroll.js';
import type { ComputedRef, Ref } from 'vue';
import { DI } from '@/di.js';
import { computeOffsets, computeRange, findFirstItemEndingAfter } from '@/utility/virtual-list.js';

const DEFAULT_ESTIMATED_ITEM_HEIGHT = 200;
const INITIAL_RENDER_COUNT = 10;
const MIN_OVERSCAN = 800;
export const MIN_OVERSCAN_ITEMS = 5;

export type VirtualListRow<T> = {
	item: T;
	index: number;
};

/**
 * 可変高さのアイテムを持つリストを、表示範囲付近だけ描画する。
 *
 * - 各行は listEl の直接の子要素として `data-virtual-id` 属性を付けて描画すること
 * - 表示範囲より上のアイテムの高さが変わったり、上にアイテムが増減したときは、
 *   表示中のアイテムが動かないようにスクロール位置を補正する。
 *   ただしリスト先頭が見えている場合は補正しない (新着を先頭に表示するため)
 * - KeepAlive で非表示になったときは計測・イベントを止め、行を描画しない
 *   戻ったときは保存したアンカー (アイテムIDとビューポート上端からの距離) に位置を戻す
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
	/**
	 * 明示的な先頭へのスムーズスクロール中など、自動のスクロール位置補正を抑止する
	 */
	isScrollCorrectionSuppressed?: () => boolean;
}): {
	rows: ComputedRef<VirtualListRow<T>[]>;
	visibleRange: Readonly<Ref<{ start: number; end: number; }>>;
	paddingTop: ComputedRef<number>;
	paddingBottom: ComputedRef<number>;
	forgetAnchor: () => void;
	/**
	 * 計測済みならその高さ、未計測なら推定高さを返す (切り離したアイテムの仮行に使う)
	 */
	getItemHeight: (id: string) => number;
	/**
	 * 先頭が見えている状態 (viewportTop <= 0) から履歴を先頭に追加する直前に呼ぶ。
	 * 通常の新着 prepend と違い、追加前の先頭アイテムが動かないようアンカーを維持する。
	 */
	keepAnchorForPrepend: () => void;
	/**
	 * 明示的な先頭へのスムーズスクロールを始めるときに呼ぶ。先頭側の leadingCount 件 (仮行) を飛ばし、
	 * それより後ろの範囲を流しながら移動する。スクロールの全高と位置は変えない。
	 * 一番上に見えている行が飛ばす範囲にある場合は何もしない。
	 *
	 * 成功してリストを差し替えるときは forgetAnchor を呼ぶ。
	 * それ以外で終了するときは、戻り値の関数か signal で、表示していた行の実際の位置へ移す。
	 */
	beginScrollToTop: (leadingCount: number, signal?: AbortSignal) => () => void;
} {
	const { items, listEl, enabled } = options;
	const estimatedItemHeight = options.estimatedItemHeight ?? DEFAULT_ESTIMATED_ITEM_HEIGHT;

	// shallowRef + triggerRef で更新される配列でも再計算されるように、毎回新しい配列を返す
	const ids = computed(() => items.value.map(x => x.id));

	if (!enabled) {
		return {
			rows: computed(() => items.value.map((item, index) => ({ item, index }))),
			visibleRange: shallowRef({ start: 0, end: 0 }),
			paddingTop: computed(() => 0),
			paddingBottom: computed(() => 0),
			forgetAnchor: () => {},
			keepAnchorForPrepend: () => {},
			beginScrollToTop: () => () => {},
			getItemHeight: () => estimatedItemHeight,
		};
	}

	const stickyTop = inject(DI.currentStickyTop, null);
	const heights = new Map<string, number>();
	const heightsVersion = ref(0);
	const start = ref(0);
	const end = ref(INITIAL_RENDER_COUNT);
	const visibleRange = shallowRef({ start: 0, end: 0 });

	// KeepAlive で非アクティブになっている間は行を描画せず、高さの合計だけを維持する
	const deactivated = ref(false);
	const savedTotalHeight = ref<number | null>(null);

	// 先頭への移動中、リストの中身を上にずらしている量
	const shift = shallowRef(0);
	// 先頭への移動中の状態。boundary は飛ばす範囲の直後の行
	let motion: { boundaryId: string; boundaryIndex: number; startScrollTop: number; } | null = null;

	const offsets = computed(() => {
		if (deactivated.value) return [0];
		// eslint-disable-next-line @typescript-eslint/no-unused-expressions
		heightsVersion.value;
		return computeOffsets(ids.value, heights, estimatedItemHeight);
	});

	const rows = computed(() => {
		if (deactivated.value) return [];
		const all = items.value;
		const s = Math.min(start.value, all.length);
		const e = Math.min(end.value, all.length);
		const result: VirtualListRow<T>[] = [];
		for (let i = s; i < e; i++) {
			result.push({ item: all[i], index: i });
		}
		return result;
	});

	const paddingTop = computed(() => {
		if (deactivated.value) return 0;
		return Math.max(0, offsets.value[Math.min(start.value, ids.value.length)] - shift.value);
	});
	const paddingBottom = computed(() => {
		if (deactivated.value) return savedTotalHeight.value ?? 0;
		const o = offsets.value;
		// paddingTop と合わせた量は変えず、全高を保つ
		const top = o[Math.min(start.value, ids.value.length)];
		return o[o.length - 1] - o[Math.min(end.value, ids.value.length)] + Math.min(shift.value, top);
	});

	// 表示範囲の先頭にあるアイテムと、そのビューポート上端からの距離
	let anchor: { id: string; index: number; relTop: number; } | null = null;
	let lastViewportTop: number | null = null;
	// 先頭が見えている状態でも restoreAnchor で補正するかどうか
	let restoreAtTop = false;

	const scrollContainer = shallowRef<HTMLElement | null>(null);
	let listening = false;

	function isVisible(): boolean {
		const el = listEl.value;
		return el != null && el.isConnected && el.getClientRects().length > 0;
	}

	function getScrollTop(): number {
		return scrollContainer.value?.scrollTop ?? window.scrollY;
	}

	/** 開始位置では 0、先頭に着いたときに飛ばす範囲の高さになる */
	function getShift(): number {
		if (motion == null) return 0;
		const progress = Math.min(1, Math.max(0, getScrollTop() / motion.startScrollTop));
		return offsets.value[motion.boundaryIndex] * (1 - progress);
	}

	/**
	 * リスト先頭を 0 とした座標系での、ビューポートの上端と高さ (上端は表示上ずらしている分を含む)
	 */
	function getViewport(el: HTMLElement): { top: number; height: number; } {
		const listTop = el.getBoundingClientRect().top;
		const container = scrollContainer.value;
		if (container != null) {
			const rect = container.getBoundingClientRect();
			return { top: rect.top + container.clientTop - listTop + getShift(), height: container.clientHeight };
		}
		return { top: -listTop + getShift(), height: window.innerHeight };
	}

	function scrollBy(delta: number) {
		const container = scrollContainer.value;
		if (container != null) {
			container.scrollBy({ top: delta, behavior: 'instant' });
		} else {
			window.scrollBy({ top: delta, behavior: 'instant' });
		}
	}

	function captureAnchor(viewportTop: number, keepAtTop = false) {
		lastViewportTop = viewportTop;
		if (viewportTop <= 0 && !keepAtTop) {
			anchor = null;
			restoreAtTop = false;
			return;
		}
		// 固定ヘッダーに隠れた行の高さが変わっても、実際に見えている先頭行を動かさない。
		const index = findFirstItemEndingAfter(offsets.value, Math.max(viewportTop + (stickyTop?.value ?? 0), 0));
		if (index >= ids.value.length) {
			anchor = null;
			restoreAtTop = false;
			return;
		}
		anchor = {
			id: ids.value[index],
			index,
			relTop: offsets.value[index] - viewportTop,
		};
		restoreAtTop = viewportTop <= 0;
	}

	function restoreAnchor() {
		const el = listEl.value;
		if (anchor == null || el == null) return;
		if (motion != null || options.isScrollCorrectionSuppressed?.()) {
			// 抑止中はスクロール位置を動かさず、現在見えている位置を新しい基準にする
			captureAnchor(getViewport(el).top);
			return;
		}
		const index = ids.value.indexOf(anchor.id);
		if (index === -1) {
			anchor = null;
			restoreAtTop = false;
			return;
		}
		const viewportTop = getViewport(el).top;
		// 先頭にスクロールされたときは補正しない (明示的に保持したアンカーは補正する)
		if (viewportTop <= 0 && !restoreAtTop) return;
		const delta = (offsets.value[index] - viewportTop) - anchor.relTop;
		if (Math.abs(delta) >= 1) {
			scrollBy(delta);
		}
		restoreAtTop = false;
	}

	function updateRange(capture = true) {
		const el = listEl.value;
		if (el == null || deactivated.value || !isVisible()) return;

		const viewport = getViewport(el);
		const viewportBottom = viewport.top + viewport.height;
		const overscan = Math.max(viewport.height, MIN_OVERSCAN);
		const pxRange = computeRange(offsets.value, viewport.top - overscan, viewportBottom + overscan);
		const nextVisibleRange = computeRange(offsets.value, viewport.top, viewportBottom);
		// 移動中は飛ばす範囲を描画しない (paddingTop が負にならないようにするためでもある)
		const minStart = motion?.boundaryIndex ?? 0;
		nextVisibleRange.start = Math.max(minStart, nextVisibleRange.start);
		nextVisibleRange.end = Math.max(nextVisibleRange.start, nextVisibleRange.end);
		if (nextVisibleRange.start !== visibleRange.value.start || nextVisibleRange.end !== visibleRange.value.end) {
			visibleRange.value = nextVisibleRange;
		}
		const rangeStart = Math.max(minStart, Math.min(pxRange.start, nextVisibleRange.start - MIN_OVERSCAN_ITEMS));
		const rangeEnd = Math.min(ids.value.length, Math.max(pxRange.end, nextVisibleRange.end + MIN_OVERSCAN_ITEMS));
		if (rangeStart !== start.value) start.value = rangeStart;
		if (rangeEnd !== end.value) end.value = rangeEnd;
		shift.value = getShift();

		// 先頭が見えている場合は capture しないときもアンカーを捨て、新着を通常どおり表示できるようにする
		if (capture || viewport.top <= 0) captureAnchor(viewport.top);
	}

	function setHeight(row: HTMLElement, height: number): boolean {
		const id = row.dataset.virtualId;
		if (id == null || heights.get(id) === height) return false;
		heights.set(id, height);
		return true;
	}

	function onHeightsChanged() {
		if (deactivated.value) return;
		heightsVersion.value++;
		restoreAnchor();
		updateRange();
	}

	// リアクションの増減、CWや長文の展開、画像の読み込みなどによる高さの変化を拾う
	const resizeObserver = new ResizeObserver((entries) => {
		if (deactivated.value || !isVisible()) return;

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
		if (deactivated.value) return;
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

	function startObserving(el: HTMLElement) {
		if (!listening) {
			scrollContainer.value = getScrollContainer(el);
			addListeners();
		}
		mutationObserver.observe(el, { childList: true });
	}

	function stopObserving() {
		removeListeners();
		if (observeRafId != null) {
			window.cancelAnimationFrame(observeRafId);
			observeRafId = null;
		}
		mutationObserver.disconnect();
		resizeObserver.disconnect();
		observedRows.clear();
		pendingRows.clear();
	}

	// ミュート解除などで行のコンポーネントのルート要素が置き換わると items が変わらないまま行の要素が変わるため、
	// listEl の直接の子の入れ替わりを監視して計測対象を同期し直す
	const mutationObserver = new MutationObserver(() => {
		if (!deactivated.value) syncObservedRows();
	});

	watch(listEl, (el) => {
		mutationObserver.disconnect();
		if (el != null && !deactivated.value) {
			startObserving(el);
			syncObservedRows();
			updateRange();
		} else if (el == null) {
			syncObservedRows();
		}
	}, { immediate: true, flush: 'post' });

	// 先頭に追加されたアイテムの数 (アニメーション待ち)
	let pendingPrependCount = 0;

	// アイテムが増減したら、描画前に描画範囲をアンカーに合わせてずらしておく
	watch(ids, (newIds, oldIds) => {
		// アンカーが無い (= 先頭が見えている) ときに先頭へ追加された場合だけアニメーションする
		const el = listEl.value;
		if (!deactivated.value && options.animatePrepend && anchor == null && el != null && oldIds.length > 0 && newIds[0] !== oldIds[0] && isVisible() && getViewport(el).top <= 0) {
			const index = newIds.indexOf(oldIds[0]);
			pendingPrependCount = index > 0 ? index : 0;
		} else {
			pendingPrependCount = 0;
		}

		const idSet = new Set(newIds);
		for (const id of heights.keys()) {
			if (!idSet.has(id)) heights.delete(id);
		}

		if (motion != null) {
			const index = newIds.indexOf(motion.boundaryId);
			// 境目の行が削除されたときは、同じ位置に繰り上がった行を境目にする
			if (index !== -1) {
				motion.boundaryIndex = index;
			} else if (motion.boundaryIndex < newIds.length) {
				motion.boundaryId = newIds[motion.boundaryIndex];
			} else {
				motion = null;
				shift.value = 0;
			}
		}

		if (anchor != null) {
			const index = newIds.indexOf(anchor.id);
			if (index === -1) {
				anchor = null;
				restoreAtTop = false;
			} else {
				const shift = index - anchor.index;
				if (!deactivated.value && shift !== 0) {
					start.value = Math.max(0, start.value + shift);
					end.value = Math.max(start.value + 1, end.value + shift);
				}
				anchor.index = index;
			}
		}

		if (deactivated.value) return;
		if (start.value >= newIds.length) {
			start.value = Math.max(0, newIds.length - INITIAL_RENDER_COUNT);
			end.value = newIds.length;
		} else if (end.value > newIds.length) {
			end.value = newIds.length;
		}
	}, { flush: 'pre' });

	watch(rows, () => {
		if (!deactivated.value) syncObservedRows();
	}, { flush: 'post' });

	watch(ids, () => {
		if (deactivated.value) return;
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

	function getItemHeight(id: string): number {
		return heights.get(id) ?? estimatedItemHeight;
	}

	function forgetAnchor() {
		// リストを差し替えて先頭を表示するので、ずらした分をスクロール位置に反映せず破棄する
		motion = null;
		shift.value = 0;
		anchor = null;
		restoreAtTop = false;
	}

	function keepAnchorForPrepend() {
		if (deactivated.value) return;
		const el = listEl.value;
		if (el == null || !isVisible()) return;
		captureAnchor(getViewport(el).top, true);
	}

	/** ずらすのをやめ、表示していた行が同じ場所に残るスクロール位置へ移す */
	function endScrollToTop(target: NonNullable<typeof motion>) {
		if (motion !== target) return;
		const delta = getShift();
		motion = null;
		shift.value = 0;
		// 非表示のときは共有しているスクロール位置を動かさない (復帰時にアンカーから戻す)
		if (deactivated.value || !isVisible()) return;
		if (delta >= 1) scrollBy(delta);
		updateRange();
	}

	function beginScrollToTop(leadingCount: number, signal?: AbortSignal): () => void {
		if (motion != null) endScrollToTop(motion);
		const el = listEl.value;
		if (signal?.aborted || el == null || deactivated.value || !isVisible()) return () => {};
		if (leadingCount <= 0 || leadingCount >= ids.value.length) return () => {};
		const startScrollTop = getScrollTop();
		const leadingHeight = offsets.value[leadingCount];
		if (startScrollTop <= leadingHeight || getViewport(el).top + (stickyTop?.value ?? 0) < leadingHeight) return () => {};

		const target = { boundaryId: ids.value[leadingCount], boundaryIndex: leadingCount, startScrollTop };
		motion = target;
		updateRange();
		// アンマウントに伴う中断では DOM がまだ残っているため、終わるのを待ってから判断する
		signal?.addEventListener('abort', () => queueMicrotask(() => endScrollToTop(target)), { once: true });
		return () => endScrollToTop(target);
	}

	function deactivate() {
		if (deactivated.value) return;

		// onDeactivated 時点では DOM が切り離されているため、最後に計測した位置から復元する
		if (anchor == null && ids.value.length > 0 && lastViewportTop != null && lastViewportTop <= 0) {
			anchor = { id: ids.value[0], index: 0, relTop: -lastViewportTop };
		}
		if (anchor != null) restoreAtTop = true;
		pendingPrependCount = 0;
		// アンカーは表示していた行を指しているので、ずれを捨てるだけで復帰時にその行へ戻る
		motion = null;
		shift.value = 0;

		// 行を消してもリスト全体の高さが変わらないように、高さの合計を保存する。
		// 計測値は復帰後にスクロールバーの位置と長さが変わらないように保持する (削除されたアイテムの分は ids の監視で解放する)
		savedTotalHeight.value = offsets.value[offsets.value.length - 1] ?? 0;
		deactivated.value = true;
		start.value = 0;
		end.value = 0;

		stopObserving();
	}

	function activate() {
		if (!deactivated.value) return;
		deactivated.value = false;
		savedTotalHeight.value = null;

		const el = listEl.value;
		if (el != null) startObserving(el);

		// padding が保持した高さに基づく値に切り替わった DOM を反映してから位置を復元する
		nextTick(() => {
			if (deactivated.value) return;
			const currentEl = listEl.value;
			if (currentEl == null) return;
			restoreAnchor();
			// 非表示中に増えた未計測の行があるとアンカーが隣の行にずれるため、再取得は実測後に任せる
			updateRange(false);
			syncObservedRows();
		});
	}

	onActivated(activate);
	onDeactivated(deactivate);
	onUnmounted(() => {
		stopObserving();
		heights.clear();
		motion = null;
		anchor = null;
	});

	return {
		rows,
		visibleRange,
		paddingTop,
		paddingBottom,
		forgetAnchor,
		keepAnchorForPrepend,
		beginScrollToTop,
		getItemHeight,
	};
}
