/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue';
import type { Ref } from 'vue';
import { preferReactive, preferState } from '../setup.unit.js';
import { globalEvents } from '@/events.js';
import { useScrollPositionKeeper } from '@/composables/use-scroll-position-keeper.js';
import PageWithHeader from '@/components/global/PageWithHeader.vue';

vi.mock('@/router.js', () => ({
	useRouter: () => ({ useListener: vi.fn() }),
}));

const TABS = ['home', 'local', 'social'].map(key => ({ key, title: key }));
const PREF_KEYS = ['enableHorizontalSwipe', 'animation', 'showPageTabBarBottom'];
const originalState = Object.fromEntries(PREF_KEYS.map(key => [key, preferState[key]]));
const originalReactive = {
	enableHorizontalSwipe: preferReactive.enableHorizontalSwipe,
	animation: preferReactive.animation,
};
const STUBS = {
	transition: false,
	MkStickyContainer: { template: '<div><slot /></div>' },
	MkPageHeader: true,
};

type PageOptions = {
	animateTabChanges?: boolean;
	horizontalSwipe: boolean;
	animation: boolean;
};

const containers: HTMLElement[] = [];

function restore(target: Record<string, unknown>, key: string, value: unknown) {
	if (value === undefined) delete target[key];
	else target[key] = value;
}

afterEach(() => {
	cleanup();
	for (const container of containers.splice(0)) container.remove();
	vi.useRealTimers();
	for (const key of PREF_KEYS) restore(preferState, key, originalState[key]);
	for (const [key, value] of Object.entries(originalReactive)) restore(preferReactive, key, value);
	vi.restoreAllMocks();
});

async function flush() {
	await nextTick();
	await nextTick();
}

async function finishRestore() {
	vi.advanceTimersByTime(100);
	await flush();
}

async function revisit(show: Ref<boolean>) {
	show.value = false;
	await flush();
	show.value = true;
	await flush();
}

function setPreferences(options: PageOptions) {
	preferState.enableHorizontalSwipe = options.horizontalSwipe;
	preferState.animation = options.animation;
	preferState.showPageTabBarBottom = false;
	preferReactive.enableHorizontalSwipe = ref(options.horizontalSwipe);
	preferReactive.animation = ref(options.animation);
}

function renderPage(options: PageOptions, keptAlive = false) {
	setPreferences(options);
	const tab = ref('home');
	const show = ref(true);
	const page = () => h(PageWithHeader, {
		tabs: TABS,
		tab: tab.value,
		swipable: true,
		animateTabChanges: options.animateTabChanges ?? false,
		'onUpdate:tab': (key: string | undefined) => { if (key != null) tab.value = key; },
	}, {
		default: () => h('div', { 'data-testid': 'content' }, tab.value),
		pinned: () => h('div', { 'data-testid': 'pinned' }, 'pinned'),
	});
	const Root = defineComponent({
		setup: () => () => keptAlive
			? h(KeepAlive, null, { default: () => show.value ? page() : h('div', { 'data-testid': 'other' }) })
			: page(),
	});
	const view = render(Root, { global: { stubs: STUBS } });

	return {
		...view,
		tab,
		show,
		swiper: () => view.container.querySelector<HTMLElement>('[class*="transitionRoot"]'),
		contents: () => [...view.container.querySelectorAll<HTMLElement>('[data-testid="content"]')].map(el => el.textContent),
		pinned: () => view.container.querySelector<HTMLElement>('[data-testid="pinned"]'),
		switchTab: async (key: string) => {
			tab.value = key;
			await flush();
		},
	};
}

function hasClass(el: Element | null, name: string): boolean {
	return el != null && [...el.classList].some(className => className.includes(name));
}

function direction(container: Element, name: 'Left' | 'Right') {
	return container.querySelector(`[class*="swipeAnimation${name}"]`);
}

function makeScrollContainer(root: Element, initialTop: number) {
	const container = root.querySelector<HTMLElement>('._pageScrollable')!;
	container.style.overflowY = 'auto';
	container.scrollTop = initialTop;
	return {
		el: container,
		get: () => container.scrollTop,
		set: (value: number) => { container.scrollTop = value; },
	};
}

async function mountReactivatedPage(options: PageOptions) {
	vi.useFakeTimers();
	const view = renderPage(options, true);
	const scroll = makeScrollContainer(view.container, 500);
	await flush();
	await finishRestore();
	await revisit(view.show);
	return { ...view, scroll };
}

function mountKeeperHarness(options?: Parameters<typeof useScrollPositionKeeper>[1]) {
	const container = document.createElement('div');
	document.body.appendChild(container);
	containers.push(container);
	container.scrollTop = 500;
	let anchorContentY = 800;
	const anchor = document.createElement('div');
	anchor.dataset.scrollAnchor = 'a';
	anchor.getBoundingClientRect = () => ({ top: anchorContentY - container.scrollTop }) as DOMRect;
	container.appendChild(anchor);
	container.getBoundingClientRect = () => ({ top: 0, height: 2000 }) as DOMRect;

	let cancel!: () => void;
	const show = ref(true);
	const Child = defineComponent({
		setup() {
			const el = ref<HTMLElement | null>(container);
			cancel = useScrollPositionKeeper(el, options);
			return () => h('div');
		},
	});
	render(defineComponent({
		setup: () => () => h(KeepAlive, null, {
			default: () => show.value ? h(Child) : h('div'),
		}),
	}));

	const setShown = async (shown: boolean) => {
		show.value = shown;
		await flush();
	};

	return {
		container,
		show,
		setShown,
		revisit: async () => {
			await setShown(false);
			await setShown(true);
		},
		getTop: () => container.scrollTop,
		setTop: (value: number) => { container.scrollTop = value; },
		setAnchorY: (value: number) => { anchorContentY = value; },
		cancel: () => cancel(),
	};
}

async function prepareKeeper(options?: Parameters<typeof useScrollPositionKeeper>[1]) {
	vi.useFakeTimers();
	const keeper = mountKeeperHarness(options);
	await flush();
	await finishRestore();
	keeper.container.dispatchEvent(new Event('pointerdown'));
	await keeper.revisit();
	return keeper;
}

describe('timeline tab slide with animateTabChanges', () => {
	test('switches tabs in both directions with animation when horizontal swipe is off', async () => {
		const view = renderPage({ animateTabChanges: true, horizontalSwipe: false, animation: true });

		expect(view.swiper()).not.toBeNull();
		expect(hasClass(view.swiper(), 'enableAnimation')).toBe(true);
		expect(hasClass(view.swiper(), 'enableSwipe')).toBe(false);
		expect(view.contents()).toEqual(['home']);

		await view.switchTab('local');
		expect(view.contents()).toContain('local');
		expect(direction(view.container, 'Left')).not.toBeNull();

		await view.switchTab('home');
		expect(view.contents()).toContain('home');
		expect(direction(view.container, 'Right')).not.toBeNull();
	});

	test('keeps the pinned slot DOM while switching tabs', async () => {
		const view = renderPage({ animateTabChanges: true, horizontalSwipe: false, animation: true });
		const pinned = view.pinned();
		expect(pinned).not.toBeNull();

		await view.switchTab('local');

		expect(view.pinned()).toBe(pinned);
		expect(pinned!.isConnected).toBe(true);
		expect(view.contents()).toContain('local');
	});

	test('does not regenerate content when the same tab is set again', async () => {
		const view = renderPage({ animateTabChanges: true, horizontalSwipe: false, animation: true });
		const swiper = view.swiper();
		const content = view.container.querySelector('[data-testid="content"]');

		await view.switchTab('home');

		expect(view.swiper()).toBe(swiper);
		expect(view.contents()).toEqual(['home']);
		expect(view.container.querySelector('[data-testid="content"]')).toBe(content);
		expect(direction(view.container, 'Left')).toBeNull();
		expect(direction(view.container, 'Right')).toBeNull();
	});

	test('does not animate when animation is off', async () => {
		const view = renderPage({ animateTabChanges: true, horizontalSwipe: false, animation: false });
		const pinned = view.pinned();

		expect(view.swiper()).toBeNull();
		expect(view.contents()).toEqual(['home']);

		await view.switchTab('local');

		expect(view.contents()).toEqual(['local']);
		expect(view.swiper()).toBeNull();
		expect(view.pinned()).toBe(pinned);
	});

	test('keeps the legacy behavior for pages that do not opt in', async () => {
		const plain = renderPage({ horizontalSwipe: false, animation: true });

		expect(plain.swiper()).toBeNull();
		expect(plain.contents()).toEqual(['home']);
		await plain.switchTab('local');
		expect(plain.contents()).toEqual(['local']);
		cleanup();

		const legacy = renderPage({ horizontalSwipe: true, animation: false });

		expect(legacy.swiper()).not.toBeNull();
		expect(hasClass(legacy.swiper(), 'enableSwipe')).toBe(true);
		expect(hasClass(legacy.swiper(), 'enableAnimation')).toBe(true);
	});

	test('does not animate tab clicks with animation off even when swipe layout is on', async () => {
		const view = renderPage({ animateTabChanges: true, horizontalSwipe: true, animation: false });

		expect(view.swiper()).not.toBeNull();
		expect(hasClass(view.swiper(), 'enableSwipe')).toBe(true);
		expect(hasClass(view.swiper(), 'enableAnimation')).toBe(false);

		await view.switchTab('local');

		expect(view.contents()).toEqual(['local']);
		expect(hasClass(view.swiper(), 'enableAnimation')).toBe(false);
	});

	test('resets scroll to top and offsets only the leaving layer for opt-in tab changes', async () => {
		const view = renderPage({ animateTabChanges: true, horizontalSwipe: false, animation: true });
		const scroll = makeScrollContainer(view.container, 20000);
		const oldContent = view.container.querySelector<HTMLElement>('[data-testid="content"]')!;
		const oldLayer = oldContent.parentElement!;

		await view.switchTab('local');

		expect(scroll.get()).toBe(0);
		expect(oldLayer.style.translate).toBe('0 -20000px');
		const newContent = [...view.container.querySelectorAll<HTMLElement>('[data-testid="content"]')].find(el => el.textContent === 'local')!;
		expect(newContent.parentElement!.style.translate).toBeFalsy();
	});

	test('resets scroll to top without leaving an old layer when animation is off', async () => {
		const view = renderPage({ animateTabChanges: true, horizontalSwipe: true, animation: false });
		const scroll = makeScrollContainer(view.container, 20000);

		await view.switchTab('local');

		expect(scroll.get()).toBe(0);
		expect(view.contents()).toEqual(['local']);
	});

	test('does not reset scroll or offset the leaving layer for pages that do not opt in', async () => {
		const view = renderPage({ horizontalSwipe: true, animation: true });
		const scroll = makeScrollContainer(view.container, 20000);
		const oldLayer = view.container.querySelector<HTMLElement>('[data-testid="content"]')!.parentElement!;

		await view.switchTab('local');

		expect(scroll.get()).toBe(20000);
		expect(oldLayer.style.translate).toBeFalsy();
	});

	test('stops the pending restore fallback on explicit scrollToTop for the same container', async () => {
		const view = await mountReactivatedPage({ animateTabChanges: true, horizontalSwipe: false, animation: false });

		view.scroll.set(0);
		globalEvents.emit('scrollToTop', view.scroll.el);
		await flush();
		await finishRestore();

		expect(view.scroll.get()).toBe(0);
	});

	test.each([
		['unrelated container', { animateTabChanges: true, horizontalSwipe: false, animation: false }, false],
		['non-opt-in page', { horizontalSwipe: false, animation: false }, true],
	] as const)('keeps normal restore for %s', async (_name, options, sameContainer) => {
		const view = await mountReactivatedPage(options);

		view.scroll.set(0);
		globalEvents.emit('scrollToTop', sameContainer ? view.scroll.el : document.createElement('div'));
		await flush();
		await finishRestore();

		expect(view.scroll.get()).toBe(500);
	});

	test.each([false, true])('cancels pending restore and resets scroll on tab change (animation %s)', async (animation) => {
		const view = await mountReactivatedPage({ animateTabChanges: true, horizontalSwipe: false, animation });

		expect(view.swiper() != null).toBe(animation);
		view.tab.value = 'local';
		await flush();
		expect(view.scroll.get()).toBe(0);
		await finishRestore();
		expect(view.scroll.get()).toBe(0);
	});

	test('cancelRestore clears the old anchor and resumes capturing after the next scroll', async () => {
		const keeper = await prepareKeeper();
		keeper.cancel();
		keeper.setTop(0);
		await finishRestore();
		expect(keeper.getTop()).toBe(0);

		await keeper.revisit();
		await finishRestore();
		expect(keeper.getTop()).toBe(0);

		keeper.setTop(200);
		keeper.container.dispatchEvent(new Event('pointerdown'));
		await keeper.setShown(false);
		keeper.setTop(0);
		await keeper.setShown(true);
		expect(keeper.getTop()).toBe(200);
	});

	test('restores the anchor after the first layout reflow and cancels the frame restore on top move', async () => {
		const keeper = await prepareKeeper({ restoreAfterReflow: true });
		keeper.setAnchorY(700);
		vi.advanceTimersByTime(40);
		expect(keeper.getTop()).toBe(400);
		await finishRestore();
		expect(keeper.getTop()).toBe(400);

		await keeper.revisit();
		keeper.cancel();
		keeper.setTop(0);
		keeper.setAnchorY(500);
		vi.advanceTimersByTime(40);
		expect(keeper.getTop()).toBe(0);
		await finishRestore();
		expect(keeper.getTop()).toBe(0);
	});

	test.each(['wheel', 'touchmove', 'Home'])('cancels anchor restore on %s input during the restore window', async (input) => {
		const keeper = await prepareKeeper({ cancelOnInput: true });
		keeper.setTop(300);
		if (input === 'Home') {
			const button = document.createElement('button');
			keeper.container.appendChild(button);
			button.focus();
			button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
		} else {
			keeper.container.dispatchEvent(new Event(input));
		}
		await finishRestore();
		expect(keeper.getTop()).toBe(300);
	});

	test('does not cancel restore for excluded input and removes input listeners after completion', async () => {
		const keeper = await prepareKeeper({ cancelOnInput: true });
		keeper.setTop(0);
		const button = document.createElement('button');
		const input = document.createElement('input');
		keeper.container.append(button, input);
		button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
		await finishRestore();
		expect(keeper.getTop()).toBe(500);

		keeper.setTop(0);
		keeper.container.dispatchEvent(new Event('wheel'));
		await keeper.revisit();
		expect(keeper.getTop()).toBe(500);
		await finishRestore();
	});

	test('keeps the 100ms restore when input cancellation is not opted in', async () => {
		const keeper = await prepareKeeper();
		keeper.setTop(300);
		keeper.container.dispatchEvent(new Event('wheel'));
		await finishRestore();
		expect(keeper.getTop()).toBe(500);
	});
});
