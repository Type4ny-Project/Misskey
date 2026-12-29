/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp, defineComponent, effectScope, h, nextTick, ref } from 'vue';
import type { Ref } from 'vue';
import { LAZY_IMAGE_DELAY_MS, provideTimelineImagePreload, useDecodedImage, useLazyImage } from '@/composables/use-lazy-image.js';

type ObserverCallback = (entries: IntersectionObserverEntry[], observer: IntersectionObserver) => void;

class FakeIntersectionObserver {
	static instances: FakeIntersectionObserver[] = [];

	readonly callback: ObserverCallback;
	readonly targets = new Set<Element>();
	disconnected = false;

	constructor(callback: ObserverCallback) {
		this.callback = callback;
		FakeIntersectionObserver.instances.push(this);
	}

	observe(target: Element) {
		this.targets.add(target);
	}

	unobserve(target: Element) {
		this.targets.delete(target);
	}

	disconnect() {
		this.disconnected = true;
		this.targets.clear();
	}

	trigger(target: Element, isIntersecting: boolean) {
		this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
	}
}

const originalIntersectionObserver = globalThis.IntersectionObserver;

function setupScope<T>(factory: () => T) {
	const scope = effectScope();
	const value = scope.run(factory)!;
	return { scope, value };
}

async function flushAsync() {
	await nextTick();
	await nextTick();
	await Promise.resolve();
	await Promise.resolve();
}

describe('useLazyImage', () => {
	beforeEach(() => {
		FakeIntersectionObserver.instances = [];
		vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		if (originalIntersectionObserver === undefined) {
			Reflect.deleteProperty(globalThis, 'IntersectionObserver');
		} else {
			vi.stubGlobal('IntersectionObserver', originalIntersectionObserver);
		}
	});

	test('shares one observer and becomes visible only after staying near the viewport', async () => {
		vi.useFakeTimers();
		const targetA = ref<Element | null>(null);
		const targetB = ref<Element | null>(null);
		const { scope, value: [visibleA, visibleB] } = setupScope(() => [
			useLazyImage(targetA),
			useLazyImage(targetB),
		] as const);

		const elA = document.createElement('div');
		const elB = document.createElement('div');
		targetA.value = elA;
		targetB.value = elB;
		await nextTick();

		expect(FakeIntersectionObserver.instances).toHaveLength(1);
		const observer = FakeIntersectionObserver.instances[0]!;
		expect(observer.targets).toEqual(new Set([elA, elB]));

		observer.trigger(elA, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS - 1);
		expect(visibleA.value).toBe(false);
		vi.advanceTimersByTime(1);
		expect(visibleA.value).toBe(true);
		expect(observer.targets.has(elA)).toBe(false);
		expect(observer.disconnected).toBe(false);

		observer.trigger(elB, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS);
		expect(visibleB.value).toBe(true);
		expect(observer.disconnected).toBe(true);
		scope.stop();
	});

	test('cancels loading for elements that quickly pass through the viewport', async () => {
		vi.useFakeTimers();
		const target = ref<Element | null>(null);
		const { scope, value: visible } = setupScope(() => useLazyImage(target));

		const el = document.createElement('div');
		target.value = el;
		await nextTick();
		const observer = FakeIntersectionObserver.instances[0]!;

		observer.trigger(el, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS / 2);
		observer.trigger(el, false);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS * 10);
		expect(visible.value).toBe(false);

		observer.trigger(el, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS);
		expect(visible.value).toBe(true);
		scope.stop();
	});

	test('cleans up timers and observer registration when disposed while waiting', async () => {
		vi.useFakeTimers();
		const target = ref<Element | null>(null);
		const { scope, value: visible } = setupScope(() => useLazyImage(target));

		const el = document.createElement('div');
		target.value = el;
		await nextTick();
		const observer = FakeIntersectionObserver.instances[0]!;

		observer.trigger(el, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS / 2);
		scope.stop();
		expect(observer.disconnected).toBe(true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS);
		expect(visible.value).toBe(false);
	});

	test('ignores stale intersection entries after cleanup and does not affect later registrations', async () => {
		vi.useFakeTimers();
		const target = ref<Element | null>(null);
		const { scope, value: visible } = setupScope(() => useLazyImage(target));

		const el = document.createElement('div');
		target.value = el;
		await nextTick();
		const observer = FakeIntersectionObserver.instances[0]!;

		target.value = null;
		await nextTick();
		expect(observer.targets.has(el)).toBe(false);
		expect(observer.disconnected).toBe(true);

		observer.trigger(el, true);
		target.value = el;
		await nextTick();
		expect(FakeIntersectionObserver.instances).toHaveLength(2);
		const nextObserver = FakeIntersectionObserver.instances[1]!;
		expect(nextObserver.targets.has(el)).toBe(true);

		observer.trigger(el, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS - 1);
		expect(visible.value).toBe(false);
		vi.advanceTimersByTime(1);
		expect(visible.value).toBe(false);

		nextObserver.trigger(el, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS);
		expect(visible.value).toBe(true);
		scope.stop();
	});

	test('switches observation to a new element and cleans up the old one', async () => {
		vi.useFakeTimers();
		const target = ref<Element | null>(null);
		const { scope, value: visible } = setupScope(() => useLazyImage(target));

		const elA = document.createElement('div');
		const elB = document.createElement('div');
		target.value = elA;
		await nextTick();
		const observer = FakeIntersectionObserver.instances[0]!;

		observer.trigger(elA, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS / 2);
		target.value = elB;
		await nextTick();
		expect(observer.disconnected).toBe(true);
		expect(FakeIntersectionObserver.instances).toHaveLength(2);
		const nextObserver = FakeIntersectionObserver.instances[1]!;
		expect(nextObserver.targets).toEqual(new Set([elB]));

		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS * 2);
		expect(visible.value).toBe(false);

		observer.trigger(elA, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS * 2);
		expect(visible.value).toBe(false);

		nextObserver.trigger(elB, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS);
		expect(visible.value).toBe(true);
		expect(nextObserver.disconnected).toBe(true);
		scope.stop();
	});

	test('resets visibility and re-observes when the target element is replaced after loading', async () => {
		vi.useFakeTimers();
		const target = ref<Element | null>(null);
		const { scope, value: visible } = setupScope(() => useLazyImage(target));

		const elA = document.createElement('div');
		const elB = document.createElement('div');
		target.value = elA;
		await nextTick();
		FakeIntersectionObserver.instances[0]!.trigger(elA, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS);
		expect(visible.value).toBe(true);

		target.value = elB;
		await nextTick();
		expect(visible.value).toBe(false);
		expect(FakeIntersectionObserver.instances).toHaveLength(2);
		const nextObserver = FakeIntersectionObserver.instances[1]!;
		expect(nextObserver.targets).toEqual(new Set([elB]));

		nextObserver.trigger(elB, true);
		vi.advanceTimersByTime(LAZY_IMAGE_DELAY_MS);
		expect(visible.value).toBe(true);
		scope.stop();
	});

	function mountPreloadHarness(targetEl: Element, preloadable: () => boolean = () => true) {
		const root = document.createElement('div');
		document.body.appendChild(root);
		const target = ref<Element | null>(targetEl);
		let visible!: Readonly<Ref<boolean>>;
		let setIds!: (ids: ReadonlySet<string>) => void;
		const Child = defineComponent({
			setup() {
				visible = useLazyImage(target, true, preloadable);
				return () => h('div');
			},
		});
		const app = createApp(defineComponent({
			setup() {
				const ids = provideTimelineImagePreload();
				setIds = (next) => { ids.value = next; };
				return () => h(Child);
			},
		}));
		app.mount(root);
		return {
			visible: () => visible.value,
			setIds,
			unmount: () => {
				app.unmount();
				root.remove();
			},
		};
	}

	function createPreloadTarget(rowId: string, rendered = true) {
		const row = document.createElement('div');
		row.dataset.virtualId = rowId;
		const el = document.createElement('div');
		el.getClientRects = () => (rendered ? [{}] : []) as unknown as DOMRectList;
		row.appendChild(el);
		document.body.appendChild(row);
		return { row, el };
	}

	test('preloads only matching timeline rows and keeps loaded state', async () => {
		const { row, el } = createPreloadTarget('n1');
		const harness = mountPreloadHarness(el);
		try {
			await nextTick();
			const observer = FakeIntersectionObserver.instances[0]!;
			expect(harness.visible()).toBe(false);
			expect(observer.targets.has(el)).toBe(true);

			harness.setIds(new Set(['other']));
			await nextTick();
			expect(harness.visible()).toBe(false);

			harness.setIds(new Set(['n1']));
			await nextTick();
			expect(harness.visible()).toBe(true);
			expect(observer.targets.has(el)).toBe(false);

			harness.setIds(new Set());
			await nextTick();
			expect(harness.visible()).toBe(true);
		} finally {
			harness.unmount();
			row.remove();
		}
	});

	test('preloads when preloadable changes from false to true', async () => {
		const { row, el } = createPreloadTarget('n1');
		const preloadable = ref(false);
		const harness = mountPreloadHarness(el, () => preloadable.value);
		try {
			await nextTick();
			harness.setIds(new Set(['n1']));
			await nextTick();
			expect(harness.visible()).toBe(false);

			preloadable.value = true;
			await nextTick();
			expect(harness.visible()).toBe(true);
		} finally {
			harness.unmount();
			row.remove();
		}
	});

	test('does not preload hidden elements', async () => {
		const { row, el } = createPreloadTarget('n1', false);
		const harness = mountPreloadHarness(el);
		try {
			await nextTick();
			harness.setIds(new Set(['n1']));
			await nextTick();
			expect(harness.visible()).toBe(false);
		} finally {
			harness.unmount();
			row.remove();
		}
	});

	test('returns immediately when disabled or when IntersectionObserver is unavailable', async () => {
		const disabledTarget = ref<Element | null>(null);
		const disabled = setupScope(() => useLazyImage(disabledTarget, false));
		expect(disabled.value.value).toBe(true);
		disabledTarget.value = document.createElement('div');
		await nextTick();
		expect(disabled.value.value).toBe(true);
		expect(FakeIntersectionObserver.instances).toHaveLength(0);
		disabled.scope.stop();

		vi.stubGlobal('IntersectionObserver', undefined);
		const enabledTarget = ref<Element | null>(null);
		const enabled = setupScope(() => useLazyImage(enabledTarget));
		enabledTarget.value = document.createElement('div');
		await nextTick();
		expect(enabled.value.value).toBe(true);
		enabled.scope.stop();
	});
});

describe('useDecodedImage', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('ignores stale decode results after src changes', async () => {
		const img = ref<HTMLImageElement | null>(null);
		const src = ref<string | null>('first');
		const { scope, value: loaded } = setupScope(() => useDecodedImage(img, src));

		let rejectFirst!: (error: Error) => void;
		const decode = vi.fn()
			.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }))
			.mockImplementationOnce(() => Promise.resolve());
		const el = { decode } as unknown as HTMLImageElement;
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		img.value = el;
		await flushAsync();
		expect(decode).toHaveBeenCalledTimes(1);

		src.value = 'second';
		await flushAsync();
		expect(decode).toHaveBeenCalledTimes(2);
		expect(loaded.value).toBe(true);

		rejectFirst(new Error('stale failure'));
		await flushAsync();
		expect(loaded.value).toBe(true);
		expect(warn).not.toHaveBeenCalled();
		scope.stop();
	});

	test('logs decode failure without passing the DOM element to console', async () => {
		const img = ref<HTMLImageElement | null>(null);
		const src = ref<string | null>('broken');
		const { scope, value: loaded } = setupScope(() => useDecodedImage(img, src));

		const error = new Error('decode failed');
		const el = { decode: vi.fn().mockRejectedValue(error) } as unknown as HTMLImageElement;
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		img.value = el;
		await flushAsync();

		expect(loaded.value).toBe(false);
		expect(warn).toHaveBeenCalledWith('Error occurred during decoding image', error);
		expect(warn.mock.calls.flat()).not.toContain(el);
		scope.stop();
	});

	test('does not decode repeatedly for the same element and src', async () => {
		const img = ref<HTMLImageElement | null>(null);
		const src = ref<string | null>('same');
		const { scope, value: loaded } = setupScope(() => useDecodedImage(img, src));

		const decode = vi.fn().mockResolvedValue(undefined);
		const el = { decode } as unknown as HTMLImageElement;
		img.value = el;
		await flushAsync();
		expect(loaded.value).toBe(true);
		expect(decode).toHaveBeenCalledTimes(1);

		src.value = 'same';
		img.value = el;
		await flushAsync();
		expect(decode).toHaveBeenCalledTimes(1);
		scope.stop();
	});

	test('falls back to load/error events when decode is unavailable', async () => {
		const img = ref<HTMLImageElement | null>(null);
		const src = ref<string | null>('fallback');
		const { scope, value: loaded } = setupScope(() => useDecodedImage(img, src));

		const listeners = new Map<string, () => void>();
		const el = {
			complete: false,
			naturalWidth: 0,
			addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
			removeEventListener: (type: string) => listeners.delete(type),
		} as unknown as HTMLImageElement;
		img.value = el;
		await flushAsync();
		expect(loaded.value).toBe(false);
		expect(listeners.has('load')).toBe(true);
		expect(listeners.has('error')).toBe(true);

		listeners.get('load')?.();
		await flushAsync();
		expect(loaded.value).toBe(true);
		expect(listeners.size).toBe(0);
		scope.stop();
	});
});
