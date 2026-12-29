/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { onBeforeUnmount, onDeactivated, shallowRef } from 'vue';

// 初動が遅い環境で早く解除しないよう、最初のスクロールイベントまでは長めに待つ
const INITIAL_IDLE_TIMEOUT = 1500;
const SCROLL_IDLE_TIMEOUT = 300;
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export type ScrollTopOperation = {
	readonly arrival: Promise<boolean>;
	readonly container: HTMLElement;
	readonly signal: AbortSignal;
	isActive(): boolean;
	isSuppressing(): boolean;
	isAtTop(): boolean;
	restart(): void;
	cancel(): void;
};

function isButtonTarget(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest('button') != null;
}

export function isScrollKeyEvent(ev: KeyboardEvent): boolean {
	if (ev.defaultPrevented || !SCROLL_KEYS.has(ev.key)) return false;
	if (ev.key === ' ' && isButtonTarget(ev.target)) return false;
	const el = ev.target;
	return !(el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)));
}

function createOperation(container: HTMLElement, onInterrupt?: () => void, onRelease?: (operation: ScrollTopOperation) => void): ScrollTopOperation {
	const controller = new AbortController();
	const opts = { passive: true, signal: controller.signal };
	let reached = false;
	let timer: number | null = null;
	let lastScrollTop = container.scrollTop;
	let resolveArrival!: (reached: boolean) => void;
	const arrival = new Promise<boolean>((resolve) => {
		resolveArrival = resolve;
	});

	function clearTimer() {
		if (timer != null) {
			window.clearTimeout(timer);
			timer = null;
		}
	}

	function release(interrupted: boolean) {
		if (controller.signal.aborted) return;
		controller.abort();
		clearTimer();
		if (interrupted && !reached) {
			// ネイティブのスムーズスクロールは wheel だけでは止まらないことがあるため、
			// 現在位置へ instant スクロールして確実に止める
			container.scrollTo({ top: container.scrollTop, behavior: 'instant' });
		}
		if (!reached) resolveArrival(false);
		if (interrupted) onInterrupt?.();
		onRelease?.(operation);
	}

	function resetTimer(timeout: number) {
		clearTimer();
		timer = window.setTimeout(() => {
			timer = null;
			checkStopped();
		}, timeout);
	}

	function checkStopped() {
		if (controller.signal.aborted) return;
		if (container.scrollTop <= 0) {
			if (reached) return;
			reached = true;
			clearTimer();
			resolveArrival(true);
		} else {
			release(true);
		}
	}

	function onScroll() {
		if (controller.signal.aborted) return;
		const top = container.scrollTop;
		if (reached) {
			if (top > 0) release(true);
			return;
		}
		if (top <= 0) {
			checkStopped();
			return;
		}
		// 上へ戻るスクロール中に下方向へ動いたらユーザー操作とみなす
		if (top > lastScrollTop + 1) {
			release(true);
			return;
		}
		lastScrollTop = top;
		resetTimer(SCROLL_IDLE_TIMEOUT);
	}

	function onUserInput() {
		release(true);
	}

	function onTouchStart(ev: TouchEvent) {
		if (!isButtonTarget(ev.target)) release(true);
	}

	function onKeydown(ev: KeyboardEvent) {
		if (isScrollKeyEvent(ev)) release(true);
	}

	const operation: ScrollTopOperation = {
		arrival,
		container,
		signal: controller.signal,
		isActive: () => !controller.signal.aborted,
		isSuppressing: () => !controller.signal.aborted && !reached,
		isAtTop: () => container.scrollTop <= 0,
		restart() {
			if (!controller.signal.aborted && !reached) resetTimer(INITIAL_IDLE_TIMEOUT);
		},
		cancel: () => release(false),
	};

	if (!container.isConnected) {
		release(false);
		return operation;
	}

	container.addEventListener('scroll', onScroll, opts);
	container.addEventListener('wheel', onUserInput, opts);
	container.addEventListener('touchstart', onTouchStart, opts);
	container.addEventListener('touchmove', onUserInput, opts);
	container.addEventListener('scrollend', checkStopped, opts);
	window.addEventListener('keydown', onKeydown, opts);

	if (container.scrollTop <= 0) {
		reached = true;
		resolveArrival(true);
	} else {
		resetTimer(INITIAL_IDLE_TIMEOUT);
	}

	return operation;
}

/** 明示的な先頭スムーズ移動とリフレッシュ待ちを監視し、完了・中断時は参照を解放する */
export function useScrollTopSuppression() {
	const current = shallowRef<ScrollTopOperation | null>(null);

	function begin(container: HTMLElement, onInterrupt?: () => void): ScrollTopOperation {
		current.value?.cancel();
		const operation = createOperation(container, onInterrupt, (released) => {
			if (current.value === released) current.value = null;
		});
		if (operation.isActive()) current.value = operation;
		return operation;
	}

	function cancel() {
		current.value?.cancel();
	}

	onDeactivated(cancel);
	onBeforeUnmount(cancel);

	return {
		begin,
		cancel,
		current: () => current.value,
		isActive: () => current.value?.isActive() ?? false,
		isSuppressing: () => current.value?.isSuppressing() ?? false,
	};
}
