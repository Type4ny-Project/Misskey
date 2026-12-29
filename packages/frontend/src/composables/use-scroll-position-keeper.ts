/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { throttle } from 'throttle-debounce';
import { nextTick, onActivated, onBeforeUnmount, onDeactivated, watch } from 'vue';
import type { Ref } from 'vue';
import { isScrollKeyEvent } from '@/composables/use-scroll-top-suppression.js';

// note render skippingがオンだとズレるため、遷移直前にスクロール範囲に表示されているdata-scroll-anchor要素を特定して、復元時に当該要素までスクロールするようにする

// TODO: data-scroll-anchor がひとつも存在しない場合、または手動で useAnchor みたいなフラグをfalseで呼ばれた場合、単純にスクロール位置を使用する処理にフォールバックするようにする

export function useScrollPositionKeeper(
	scrollContainerRef: Ref<HTMLElement | null | undefined>,
	options: { restoreAfterReflow?: boolean; cancelOnInput?: boolean; } = {},
): () => void {
	const restoreAfterReflow = options.restoreAfterReflow ?? false;
	const cancelOnInput = options.cancelOnInput ?? false;
	let anchorId: string | null = null;
	// キャプチャ時のアンカー要素上端のコンテナ上端からの距離
	let anchorContainerLocalY = 0;
	let savedScrollTop = 0;
	let ready = true;
	let restoreToken = 0;
	let restoreTimer: number | null = null;
	let restoreInputAbort: AbortController | null = null;

	function stopInputListeners() {
		restoreInputAbort?.abort();
		restoreInputAbort = null;
	}

	function clearScheduledRestore() {
		restoreToken++;
		if (restoreTimer != null) {
			window.clearTimeout(restoreTimer);
			restoreTimer = null;
		}
		stopInputListeners();
	}

	function cancelRestore() {
		clearScheduledRestore();
		anchorId = null;
		savedScrollTop = 0;
		ready = true;
	}

	function listenInput() {
		if (!cancelOnInput || restoreInputAbort != null) return;
		const el = scrollContainerRef.value;
		if (!el) return;
		const abort = new AbortController();
		restoreInputAbort = abort;
		const opts = { passive: true, signal: abort.signal };
		el.addEventListener('wheel', cancelRestore, opts);
		el.addEventListener('touchmove', cancelRestore, opts);
		el.addEventListener('keydown', (ev) => {
			if (isScrollKeyEvent(ev)) cancelRestore();
		}, opts);
	}

	watch(scrollContainerRef, (el) => {
		if (!el) return;

		const captureAnchor = () => {
			if (!el) return;
			if (!ready) return;

			if (el.scrollTop < 100) {
				// 上部にいるときはanchorを参照するとズレの原因になるし位置復元するメリットも乏しいため設定しない
				anchorId = null;
				return;
			}

			const scrollContainerRect = el.getBoundingClientRect();
			const viewPosition = scrollContainerRect.top + scrollContainerRect.height / 2;

			const anchorEls = el.querySelectorAll<HTMLElement>('[data-scroll-anchor]');
			for (let i = anchorEls.length - 1; i > -1; i--) { // 下から見た方が速い
				const anchorEl = anchorEls[i];
				const anchorTop = anchorEl.getBoundingClientRect().top;
				// 上端が viewPosition 以下の最初の要素（＝中央を跨ぐか、中央より上にある中で最も近いもの）を選択する
				// 最下部スクロール時に min-height による空白に viewPosition が入った場合も最後のアイテムをキャプチャできる
				if (anchorTop <= viewPosition) {
					anchorId = anchorEl.getAttribute('data-scroll-anchor');
					anchorContainerLocalY = anchorTop - scrollContainerRect.top;
					break;
				}
			}
		};

		// ほんとはscrollイベントじゃなくてonBeforeDeactivatedでやりたい
		// https://github.com/vuejs/vue/issues/9454
		// https://github.com/vuejs/rfcs/pull/284
		el.addEventListener('scroll', throttle(1000, captureAnchor), { passive: true });
		// スクロール後すぐにクリックするとthrottleによりanchorIdが古いまま残るため、
		// pointerdownで遷移直前のアンカーを同期的に取得する
		el.addEventListener('pointerdown', captureAnchor, { passive: true });
	}, {
		immediate: true,
	});

	const restore = (): boolean => {
		if (!anchorId) return false;
		const scrollContainer = scrollContainerRef.value;
		if (!scrollContainer) return false;
		const scrollAnchorEl = scrollContainer.querySelector<HTMLElement>(`[data-scroll-anchor="${CSS.escape(anchorId)}"]`);
		if (!scrollAnchorEl) return false;
		// 仮想スクロール行は useVirtualList が最新の位置を復元するため、古い中央アンカーで上書きしない
		if (scrollAnchorEl.hasAttribute('data-virtual-id')) return false;
		const anchorRect = scrollAnchorEl.getBoundingClientRect();
		// anchorContentY: コンテンツ先頭からのアンカー要素上端の距離（scrollTopに依存しない）
		const anchorContentY = scrollContainer.scrollTop + anchorRect.top - scrollContainer.getBoundingClientRect().top;
		// キャプチャ時と同じ scrollTop になるよう直接セット（コンテナ高さ変化に依存しない）
		const nextScrollTop = anchorContentY - anchorContainerLocalY;
		if (scrollContainer.scrollTop !== nextScrollTop) scrollContainer.scrollTop = nextScrollTop;
		return true;
	};

	onDeactivated(() => {
		clearScheduledRestore();
		const el = scrollContainerRef.value;
		if (el) savedScrollTop = el.scrollTop;
		ready = false;
	});

	onActivated(() => {
		clearScheduledRestore();
		const token = restoreToken;
		if (restore()) listenInput();
		nextTick(() => {
			if (token !== restoreToken) return;
			const restored = restore();
			if (restored) listenInput();
			if (restoreAfterReflow && !ready && restored) {
				window.requestAnimationFrame(() => {
					if (token !== restoreToken || ready || restoreTimer == null) return;
					window.requestAnimationFrame(() => {
						if (token !== restoreToken || ready || restoreTimer == null) return;
						restore();
					});
				});
			}
			restoreTimer = window.setTimeout(() => {
				restoreTimer = null;
				if (token !== restoreToken) return;
				restore();

				// anchor方式が失敗した場合（anchorIdがnullまたは要素が見つからない場合）の
				// フォールバック
				const el = scrollContainerRef.value;
				if (el && el.scrollTop === 0 && savedScrollTop > 0) {
					el.scrollTop = savedScrollTop;
				}

				ready = true;
				stopInputListeners();
			}, 100);
		});
	});

	onBeforeUnmount(() => {
		clearScheduledRestore();
		anchorId = null;
		savedScrollTop = 0;
		ready = false;
	});

	return cancelRestore;
}
