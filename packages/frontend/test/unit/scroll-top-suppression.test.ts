/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp, defineComponent, h, KeepAlive, nextTick, ref } from 'vue';
import { useScrollTopSuppression } from '@/composables/use-scroll-top-suppression.js';

const cleanups: (() => void)[] = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function mountComposable() {
	let api!: ReturnType<typeof useScrollTopSuppression>;
	const show = ref(true);
	const Child = defineComponent({
		setup() {
			api = useScrollTopSuppression();
			return () => h('div');
		},
	});
	const app = createApp({
		setup: () => () => h(KeepAlive, null, {
			default: () => show.value ? h(Child) : h('div', { 'data-testid': 'other' }),
		}),
	});
	const root = document.createElement('div');
	document.body.appendChild(root);
	app.mount(root);
	cleanups.push(() => {
		app.unmount();
		root.remove();
	});
	return { api, show, app };
}

function makeTarget(initialTop: number) {
	const el = document.createElement('div');
	document.body.appendChild(el);
	let top = initialTop;
	Object.defineProperty(el, 'scrollTop', {
		configurable: true,
		get: () => top,
		set: (value: number) => { top = value; },
	});
	const scrollTo = vi.fn();
	el.scrollTo = scrollTo;
	cleanups.push(() => el.remove());
	return {
		el,
		scrollTo,
		setTop(value: number) { top = value; },
		scroll() { el.dispatchEvent(new Event('scroll')); },
	};
}

describe('useScrollTopSuppression', () => {
	test('already at top releases suppression immediately but keeps monitoring for refresh wait', async () => {
		const { api } = mountComposable();
		const target = makeTarget(0);
		const onInterrupt = vi.fn();

		const operation = api.begin(target.el, onInterrupt);
		expect(api.isActive()).toBe(true);
		expect(api.isSuppressing()).toBe(false);
		expect(operation.isAtTop()).toBe(true);
		expect(operation.signal.aborted).toBe(false);
		await expect(operation.arrival).resolves.toBe(true);

		target.setTop(200);
		target.scroll();
		expect(api.isActive()).toBe(false);
		expect(operation.isAtTop()).toBe(false);
		expect(operation.signal.aborted).toBe(true);
		expect(api.current()).toBeNull();
		expect(onInterrupt).toHaveBeenCalledTimes(1);
	});

	test('releases suppression at scrollTop 0 and continues monitoring until cancel', async () => {
		const { api } = mountComposable();
		const target = makeTarget(1000);

		const operation = api.begin(target.el);
		expect(api.isSuppressing()).toBe(true);
		target.setTop(400);
		target.scroll();
		expect(api.isSuppressing()).toBe(true);

		target.setTop(0);
		target.scroll();
		await expect(operation.arrival).resolves.toBe(true);
		expect(api.isSuppressing()).toBe(false);
		expect(api.isActive()).toBe(true);
		expect(operation.signal.aborted).toBe(false);

		operation.cancel();
		expect(api.current()).toBeNull();
		expect(api.isActive()).toBe(false);
		expect(operation.signal.aborted).toBe(true);
	});

	test.each([
		['wheel', (target: ReturnType<typeof makeTarget>) => target.el.dispatchEvent(new Event('wheel'))],
		['touchstart', (target: ReturnType<typeof makeTarget>) => target.el.dispatchEvent(new Event('touchstart'))],
		['PageDown key', () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown' }))],
	])('%s while running stops native smooth at the current position', async (_name, interrupt) => {
		const { api } = mountComposable();
		const target = makeTarget(1000);
		const onInterrupt = vi.fn();

		const operation = api.begin(target.el, onInterrupt);
		expect(operation.signal.aborted).toBe(false);
		interrupt(target);
		expect(operation.signal.aborted).toBe(true);
		expect(target.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'instant' });
		await expect(operation.arrival).resolves.toBe(false);
		expect(api.current()).toBeNull();
		expect(api.isSuppressing()).toBe(false);
		expect(onInterrupt).toHaveBeenCalledTimes(1);

		target.el.dispatchEvent(new Event('wheel'));
		expect(onInterrupt).toHaveBeenCalledTimes(1);
	});

	test('ignores touchstart on button descendants but interrupts on touchmove drag', async () => {
		const { api } = mountComposable();
		const target = makeTarget(1000);
		const button = document.createElement('button');
		const child = document.createElement('span');
		button.appendChild(child);
		target.el.appendChild(button);
		const onInterrupt = vi.fn();

		const operation = api.begin(target.el, onInterrupt);
		child.dispatchEvent(new Event('touchstart', { bubbles: true }));
		expect(api.isSuppressing()).toBe(true);
		expect(onInterrupt).not.toHaveBeenCalled();

		button.dispatchEvent(new Event('touchmove', { bubbles: true }));
		expect(api.isSuppressing()).toBe(false);
		expect(operation.signal.aborted).toBe(true);
		expect(target.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'instant' });
		await expect(operation.arrival).resolves.toBe(false);
	});

	test('ignores Space on a focused button but keeps scroll keys', async () => {
		const { api } = mountComposable();
		const target = makeTarget(1000);
		const button = document.createElement('button');
		target.el.appendChild(button);

		const operation = api.begin(target.el);
		button.focus();
		button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
		expect(api.isSuppressing()).toBe(true);
		expect(operation.signal.aborted).toBe(false);

		button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
		expect(api.isSuppressing()).toBe(false);
		expect(operation.signal.aborted).toBe(true);
		await expect(operation.arrival).resolves.toBe(false);
	});

	test('does not stop native smooth on cancel or interruption after arrival', async () => {
		const { api } = mountComposable();
		const target = makeTarget(1000);
		const onInterrupt = vi.fn();

		const operation = api.begin(target.el, onInterrupt);
		operation.cancel();
		expect(operation.signal.aborted).toBe(true);
		expect(target.scrollTo).not.toHaveBeenCalled();
		expect(onInterrupt).not.toHaveBeenCalled();

		const reached = api.begin(target.el, onInterrupt);
		expect(operation.signal.aborted).toBe(true);
		expect(reached.signal.aborted).toBe(false);
		target.setTop(0);
		target.scroll();
		await expect(reached.arrival).resolves.toBe(true);
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown' }));
		expect(target.scrollTo).not.toHaveBeenCalled();
		expect(reached.isActive()).toBe(false);
		expect(reached.signal.aborted).toBe(true);
		expect(onInterrupt).toHaveBeenCalledTimes(1);
	});

	test('does not cancel on non-scroll key input inside a text field', async () => {
		const { api } = mountComposable();
		const target = makeTarget(1000);
		const input = document.createElement('input');
		document.body.appendChild(input);
		cleanups.push(() => input.remove());

		const operation = api.begin(target.el);
		input.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
		expect(api.isSuppressing()).toBe(true);

		target.setTop(0);
		target.scroll();
		await expect(operation.arrival).resolves.toBe(true);
		operation.cancel();
	});

	test('downward scroll during the scroll stops native smooth', async () => {
		const { api } = mountComposable();
		const target = makeTarget(1000);
		const operation = api.begin(target.el);

		target.setTop(500);
		target.scroll();
		expect(api.isSuppressing()).toBe(true);

		target.setTop(600);
		target.scroll();
		await expect(operation.arrival).resolves.toBe(false);
		expect(target.scrollTo).toHaveBeenCalledWith({ top: 600, behavior: 'instant' });
		expect(api.isActive()).toBe(false);
	});

	test('scrollend before top releases, while scrollend at 0 arrives', async () => {
		const { api } = mountComposable();
		const target = makeTarget(1000);

		const stopped = api.begin(target.el);
		target.setTop(300);
		target.el.dispatchEvent(new Event('scrollend'));
		await expect(stopped.arrival).resolves.toBe(false);
		expect(api.isSuppressing()).toBe(false);

		const reached = api.begin(target.el);
		target.setTop(0);
		target.el.dispatchEvent(new Event('scrollend'));
		await expect(reached.arrival).resolves.toBe(true);
		expect(api.isSuppressing()).toBe(false);
		reached.cancel();
	});

	test('a newer begin supersedes the previous arrival without stopping the new scroll', async () => {
		const { api } = mountComposable();
		const target = makeTarget(1000);

		const first = api.begin(target.el);
		const second = api.begin(target.el);
		await expect(first.arrival).resolves.toBe(false);
		expect(first.signal.aborted).toBe(true);
		expect(second.signal.aborted).toBe(false);
		expect(target.scrollTo).not.toHaveBeenCalled();
		expect(api.current()).toBe(second);
		expect(api.isSuppressing()).toBe(true);

		target.setTop(0);
		target.scroll();
		await expect(second.arrival).resolves.toBe(true);
		second.cancel();
	});

	test('idle fallback uses a longer initial grace, shorter scroll timeout, and restart', async () => {
		vi.useFakeTimers();
		const { api } = mountComposable();
		const target = makeTarget(1000);
		const onInterrupt = vi.fn();

		const noEvents = api.begin(target.el, onInterrupt);
		vi.advanceTimersByTime(1000);
		noEvents.restart();
		vi.advanceTimersByTime(1000);
		expect(noEvents.isActive()).toBe(true);
		vi.advanceTimersByTime(1000);
		await expect(noEvents.arrival).resolves.toBe(false);
		expect(api.current()).toBeNull();
		expect(onInterrupt).toHaveBeenCalledTimes(1);

		const scrolled = api.begin(target.el);
		target.setTop(900);
		target.scroll();
		vi.advanceTimersByTime(200);
		expect(scrolled.isActive()).toBe(true);
		vi.advanceTimersByTime(200);
		await expect(scrolled.arrival).resolves.toBe(false);
		expect(api.current()).toBeNull();

		const reached = api.begin(target.el);
		target.setTop(0);
		vi.advanceTimersByTime(1600);
		await expect(reached.arrival).resolves.toBe(true);
		expect(api.isSuppressing()).toBe(false);
		reached.cancel();
	});

	test('an old operation cancel does not clear a newer operation or current reference', async () => {
		const { api } = mountComposable();
		const target = makeTarget(1000);

		const first = api.begin(target.el);
		const second = api.begin(target.el);
		expect(first.signal.aborted).toBe(true);
		expect(second.signal.aborted).toBe(false);
		first.cancel();
		expect(api.current()).toBe(second);
		expect(api.isActive()).toBe(true);
		expect(api.isSuppressing()).toBe(true);

		target.setTop(0);
		target.scroll();
		await expect(second.arrival).resolves.toBe(true);
		second.cancel();
		expect(api.current()).toBeNull();
		expect(second.signal.aborted).toBe(true);
	});

	test('KeepAlive deactivation cancels a pending arrival and releases suppression', async () => {
		const { api, show } = mountComposable();
		const target = makeTarget(1000);
		const operation = api.begin(target.el);

		show.value = false;
		await nextTick();
		await expect(operation.arrival).resolves.toBe(false);
		expect(operation.signal.aborted).toBe(true);
		expect(api.isActive()).toBe(false);
		expect(api.isSuppressing()).toBe(false);
		expect(api.current()).toBeNull();
	});

	test('unmount cancels a pending arrival', async () => {
		const { api, app } = mountComposable();
		const target = makeTarget(1000);
		const operation = api.begin(target.el);

		app.unmount();
		await expect(operation.arrival).resolves.toBe(false);
		expect(operation.signal.aborted).toBe(true);
		expect(api.isActive()).toBe(false);
		expect(api.current()).toBeNull();
	});
});
