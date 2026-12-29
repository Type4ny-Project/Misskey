/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { inject, nextTick, provide, ref, shallowRef, watch } from 'vue';
import type { InjectionKey, Ref, ShallowRef } from 'vue';

export const LAZY_IMAGE_DELAY_MS = 100;

const timelineImagePreloadKey: InjectionKey<ShallowRef<ReadonlySet<string>>> = Symbol('timelineImagePreload');

export function provideTimelineImagePreload(): ShallowRef<ReadonlySet<string>> {
	const ids = shallowRef<ReadonlySet<string>>(new Set());
	provide(timelineImagePreloadKey, ids);
	return ids;
}

const ROOT_MARGIN = '200px 0px';

const alwaysVisible = ref(true);

let observer: IntersectionObserver | null = null;
const callbacks = new Map<Element, () => void>();
const timers = new Map<Element, number>();

function getObserver(): IntersectionObserver {
	if (observer != null) return observer;

	observer = new IntersectionObserver((entries, current) => {
		if (current !== observer) return;
		for (const entry of entries) {
			const el = entry.target;
			const onVisible = callbacks.get(el);
			if (onVisible == null) continue;

			if (entry.isIntersecting) {
				if (timers.has(el)) continue;
				const timer = window.setTimeout(() => {
					if (timers.get(el) !== timer) return;
					timers.delete(el);
					if (callbacks.get(el) === onVisible) onVisible();
				}, LAZY_IMAGE_DELAY_MS);
				timers.set(el, timer);
			} else {
				const timer = timers.get(el);
				if (timer != null) {
					window.clearTimeout(timer);
					timers.delete(el);
				}
			}
		}
	}, {
		rootMargin: ROOT_MARGIN,
		threshold: 0,
	});

	return observer;
}

/**
 * 画像などの要素が viewport 付近に留まったときだけ true になる。
 * 共有 IntersectionObserver と短い滞在時間で、高速スクロール中に通り過ぎるだけの行の読み込みを抑える。
 * enabled が false の場合や IntersectionObserver 非対応環境では即座に true にする。
 */
export function useLazyImage(
	target: Ref<Element | null | undefined>,
	enabled = true,
	preloadable?: () => boolean,
): Readonly<Ref<boolean>> {
	if (!enabled) return alwaysVisible;

	const visible = ref(false);
	let cleanupCurrent: (() => void) | null = null;

	const cleanupActive = () => {
		const cleanup = cleanupCurrent;
		cleanupCurrent = null;
		cleanup?.();
	};

	watch(target, (el, _previous, onCleanup) => {
		visible.value = false;
		if (el == null) return;

		if (typeof IntersectionObserver === 'undefined') {
			visible.value = true;
			return;
		}

		let currentObserver: IntersectionObserver;
		try {
			currentObserver = getObserver();
		} catch {
			visible.value = true;
			return;
		}

		const targetEl = el;
		let cleaned = false;

		function onVisible() {
			if (cleaned) return;
			visible.value = true;
			cleanup();
		}

		function cleanup() {
			if (cleaned) return;
			cleaned = true;
			if (cleanupCurrent === cleanup) cleanupCurrent = null;

			const timer = timers.get(targetEl);
			if (timer != null) {
				window.clearTimeout(timer);
				timers.delete(targetEl);
			}
			if (callbacks.get(targetEl) === onVisible) {
				callbacks.delete(targetEl);
				currentObserver.unobserve(targetEl);
				if (callbacks.size === 0) {
					currentObserver.disconnect();
					if (observer === currentObserver) observer = null;
				}
			}
		}

		cleanupCurrent = cleanup;
		callbacks.set(el, onVisible);
		currentObserver.observe(el);
		onCleanup(cleanupActive);
	}, {
		immediate: true,
	});

	const preloadIds = preloadable ? inject(timelineImagePreloadKey, null) : null;
	if (preloadIds != null && preloadable != null) {
		watch([target, preloadIds, preloadable], ([el, ids, canPreload]) => {
			if (visible.value || !canPreload || el == null || ids.size === 0) return;
			if (!el.isConnected || window.document.hidden) return;
			const rowId = el.closest('[data-virtual-id]')?.getAttribute('data-virtual-id');
			if (rowId != null && ids.has(rowId) && el.getClientRects().length > 0) {
				cleanupActive();
				visible.value = true;
			}
		}, {
			immediate: true,
		});
	}

	return visible;
}

/**
 * 画像要素の src が確定してから decode し、完了後に loaded を true にする。
 * src が切り替わった場合は watch の onCleanup で古い結果を無効化する。
 * 失敗時は DOM 要素を console に渡さず、プレースホルダ表示のままにする。
 */
export function useDecodedImage(
	img: Ref<HTMLImageElement | null | undefined>,
	src: Ref<string | null | undefined>,
): Readonly<Ref<boolean>> {
	const loaded = ref(false);
	let cancelCurrent: (() => void) | null = null;

	const cancelActive = () => {
		const cancel = cancelCurrent;
		cancelCurrent = null;
		cancel?.();
	};

	watch([img, src], async ([imageEl, currentSrc], _previous, onCleanup) => {
		loaded.value = false;
		if (imageEl == null || currentSrc == null || currentSrc === '') return;

		let cancelled = false;
		let cleanupLoad: (() => void) | null = null;

		const cancel = () => {
			if (cancelled) return;
			cancelled = true;
			cleanupLoad?.();
			cleanupLoad = null;
			if (cancelCurrent === cancel) cancelCurrent = null;
		};

		cancelCurrent = cancel;
		onCleanup(cancelActive);

		await nextTick();
		if (cancelled) return;
		const el = imageEl;

		try {
			if (typeof el.decode === 'function') {
				await el.decode();
			} else {
				await new Promise<void>((resolve, reject) => {
					function cleanup() {
						el.removeEventListener('load', onLoad);
						el.removeEventListener('error', onError);
						cleanupLoad = null;
					}

					function onLoad() {
						cleanup();
						resolve();
					}

					function onError() {
						cleanup();
						reject(new Error('Image failed to load'));
					}

					if (el.complete) {
						if (el.naturalWidth > 0) resolve();
						else reject(new Error('Image failed to load'));
						return;
					}

					cleanupLoad = () => {
						cleanup();
						resolve();
					};
					el.addEventListener('load', onLoad, { once: true });
					el.addEventListener('error', onError, { once: true });
				});
			}

			if (cancelled) return;
			loaded.value = true;
		} catch (error) {
			if (cancelled) return;
			console.warn('Error occurred during decoding image', error);
		} finally {
			if (cancelCurrent === cancel) cancelCurrent = null;
		}
	}, {
		immediate: true,
	});

	return loaded;
}
