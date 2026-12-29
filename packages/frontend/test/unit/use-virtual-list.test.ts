/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp, defineComponent, h, KeepAlive, nextTick, ref } from 'vue';
import type { App } from 'vue';
import { DI } from '@/di.js';
import { MIN_OVERSCAN_ITEMS, useVirtualList } from '@/composables/use-virtual-list.js';

class MockResizeObserver {
	public readonly observed = new Set<Element>();

	constructor(private readonly callback: ResizeObserverCallback) {}

	observe(target: Element) { this.observed.add(target); }
	unobserve(target: Element) { this.observed.delete(target); }
	disconnect() { this.observed.clear(); }
	resize(target: Element) {
		this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver);
	}
}

const resizeObservers: MockResizeObserver[] = [];
const mounted: { app: App; root: HTMLElement; }[] = [];
let scrollY = 0;
let rowHeights = new Map<string, number>();
let rafCallbacks = new Map<number, FrameRequestCallback>();
let nextRafId = 1;
const defaultRowHeight = 100;

function flushRaf() {
	const callbacks = [...rafCallbacks.values()];
	rafCallbacks = new Map();
	for (const cb of callbacks) cb(0);
}

async function settle(count = 2) {
	for (let i = 0; i < count; i++) await nextTick();
}

function mockRect(height = 0, top = 0): DOMRect {
	return { x: 0, y: top, top, left: 0, right: 0, bottom: top + height, width: 0, height, toJSON: () => ({}) } as DOMRect;
}

const rowHeight = (id: string) => rowHeights.get(id) ?? defaultRowHeight;

function makeIds(count: number, prefix = 'n'): string[] {
	return Array.from({ length: count }, (_, i) => `${prefix}${i}`);
}

function mountHarness(initialIds: string[], options: { estimatedItemHeight?: number; stickyTop?: number; isScrollCorrectionSuppressed?: () => boolean; } = {}) {
	const items = ref(initialIds.map(id => ({ id })));
	const listEl = ref<HTMLElement | null>(null);
	const show = ref(true);
	let virtualList!: ReturnType<typeof useVirtualList<{ id: string; }>>;

	const Child = defineComponent({
		setup() {
			virtualList = useVirtualList({
				items,
				listEl,
				enabled: true,
				estimatedItemHeight: options.estimatedItemHeight ?? defaultRowHeight,
				isScrollCorrectionSuppressed: options.isScrollCorrectionSuppressed,
			});
			return () => h('div', {
				ref: (el: unknown) => {
					if (el instanceof HTMLElement) {
						el.getClientRects = () => [mockRect()] as unknown as DOMRectList;
						listEl.value = el;
					} else {
						listEl.value = null;
					}
				},
				'data-testid': 'list',
			}, virtualList.rows.value.map(({ item }) => h('div', { key: item.id, 'data-virtual-id': item.id })));
		},
	});

	const app = createApp({
		setup: () => () => h(KeepAlive, null, {
			default: () => show.value ? h(Child) : h('div', { 'data-testid': 'other' }),
		}),
	});
	const root = document.createElement('div');
	if (options.stickyTop != null) app.provide(DI.currentStickyTop, ref(options.stickyTop));
	document.body.appendChild(root);
	app.mount(root);
	mounted.push({ app, root });

	return { items, listEl, show, get virtualList() { return virtualList; } };
}

async function mountReady(ids: string[]) {
	const harness = mountHarness(ids);
	await settle();
	flushRaf();
	return harness;
}

function scrollTo(y: number) {
	scrollY = y;
	window.dispatchEvent(new Event('scroll'));
}

describe('useVirtualList', () => {
	beforeEach(() => {
		scrollY = 0;
		rowHeights = new Map();
		resizeObservers.length = 0;
		rafCallbacks = new Map();
		nextRafId = 1;

		vi.stubGlobal('ResizeObserver', class {
			constructor(callback: ResizeObserverCallback) {
				const observer = new MockResizeObserver(callback);
				resizeObservers.push(observer);
				return observer as unknown as ResizeObserver;
			}
		});
		vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
			const id = nextRafId++;
			rafCallbacks.set(id, cb);
			return id;
		});
		vi.stubGlobal('cancelAnimationFrame', (id: number) => { rafCallbacks.delete(id); });
		vi.spyOn(window, 'scrollBy').mockImplementation((options?: ScrollToOptions | number) => {
			scrollY += typeof options === 'number' ? options : options?.top ?? 0;
		});
		vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
			if (this.hasAttribute('data-virtual-id')) return mockRect(rowHeight(this.dataset.virtualId!));
			if (this.dataset.testid === 'list') return mockRect(1000, -scrollY);
			return mockRect();
		});
	});

	afterEach(() => {
		for (const { app, root } of mounted.splice(0)) {
			app.unmount();
			root.remove();
		}
		vi.restoreAllMocks();
		vi.stubGlobal('ResizeObserver', undefined);
		vi.stubGlobal('requestAnimationFrame', undefined);
		vi.stubGlobal('cancelAnimationFrame', undefined);
	});

	test('releases rows and measured heights on KeepAlive deactivation and restores the anchor on activation', async () => {
		const harness = await mountReady(makeIds(40));
		scrollTo(1000);
		await settle();

		expect(harness.virtualList.rows.value.some(row => row.item.id === 'n10')).toBe(true);
		const totalBefore = harness.virtualList.paddingTop.value
			+ harness.virtualList.rows.value.reduce((sum, row) => sum + rowHeight(row.item.id), 0)
			+ harness.virtualList.paddingBottom.value;
		expect(totalBefore).toBe(4000);

		harness.show.value = false;
		await settle();
		expect(harness.virtualList.rows.value).toEqual([]);
		expect(harness.virtualList.paddingTop.value).toBe(0);
		expect(harness.virtualList.paddingBottom.value).toBe(totalBefore);
		expect(resizeObservers.every(observer => observer.observed.size === 0)).toBe(true);
		expect(document.querySelectorAll('[data-virtual-id]').length).toBe(0);

		// Paginator のウィンドウから先頭がトリミングされた状態で復帰する
		harness.items.value = harness.items.value.slice(5);
		await nextTick();
		harness.show.value = true;
		await settle(3);
		flushRaf();

		expect(scrollY).toBe(500);
		expect(harness.virtualList.rows.value.some(row => row.item.id === 'n10')).toBe(true);
		expect(harness.virtualList.rows.value.every(row => harness.items.value[row.index]?.id === row.item.id)).toBe(true);
	});

	test('restores the anchor on activation without recapturing a neighbor using estimated heights', async () => {
		rowHeights.set('n10', 200);
		const harness = mountHarness(makeIds(40), { estimatedItemHeight: 100, stickyTop: 30 });
		await settle();
		flushRaf();
		scrollTo(1000);
		await settle();
		flushRaf();
		scrollTo(1100);
		await settle();

		harness.show.value = false;
		await settle();
		harness.show.value = true;
		await settle(3);
		flushRaf();

		expect(scrollY).toBe(1100);
		expect(harness.virtualList.rows.value.some(row => row.item.id === 'n10')).toBe(true);
	});

	test('keeps the first visible row still when a row behind the sticky header grows', async () => {
		const harness = mountHarness(makeIds(40), { stickyTop: 51 });
		await settle();
		scrollTo(960);
		await settle();
		flushRaf();
		const hidden = harness.listEl.value!.querySelector('[data-virtual-id="n9"]')!;
		rowHeights.set('n9', 240);
		resizeObservers[0].resize(hidden);
		await settle();
		expect(scrollY).toBe(1100);
	});

	test('keepAnchorForPrepend keeps the current top item in place for history prepend', async () => {
		const harness = await mountReady(makeIds(30));
		scrollTo(0);
		await nextTick();

		harness.virtualList.keepAnchorForPrepend();
		harness.items.value = [{ id: 'p0' }, { id: 'p1' }, { id: 'p2' }, ...harness.items.value];
		await settle();
		flushRaf();

		expect(scrollY).toBe(300);
		expect(harness.virtualList.rows.value.some(row => row.item.id === 'n0')).toBe(true);
	});

	test('a normal prepend at the top does not preserve the anchor', async () => {
		const harness = await mountReady(makeIds(30));
		scrollTo(0);
		await nextTick();

		harness.items.value = [{ id: 'p0' }, ...harness.items.value];
		await settle();
		flushRaf();

		expect(scrollY).toBe(0);
	});

	test('head and tail trimming keeps the visible anchor and drops removed rows from observation', async () => {
		const harness = await mountReady(makeIds(40));
		scrollTo(1000);
		await settle();
		flushRaf();

		const observer = resizeObservers[resizeObservers.length - 1];
		expect(observer.observed.size).toBeGreaterThan(0);

		const removedIds = new Set(['n0', 'n1', 'n2']);
		harness.items.value = [
			...harness.items.value.slice(3),
			{ id: 'tail0' },
			{ id: 'tail1' },
			{ id: 'tail2' },
		];
		await settle();
		flushRaf();

		expect(scrollY).toBe(700);
		expect(harness.virtualList.rows.value.some(row => row.item.id === 'n10')).toBe(true);
		for (const row of harness.virtualList.rows.value) expect(removedIds.has(row.item.id)).toBe(false);
		for (const el of observer.observed) expect(removedIds.has((el as HTMLElement).dataset.virtualId!)).toBe(false);
	});

	test('suppresses automatic scroll correction while suppressed and restores it after release', async () => {
		let suppressed = false;
		const harness = mountHarness(makeIds(40), { stickyTop: 51, isScrollCorrectionSuppressed: () => suppressed });
		await settle();
		scrollTo(960);
		await settle();
		flushRaf();

		const scrollBy = vi.mocked(window.scrollBy);
		scrollBy.mockClear();

		suppressed = true;
		rowHeights.set('n9', 240);
		resizeObservers[0].resize(harness.listEl.value!.querySelector('[data-virtual-id="n9"]')!);
		await settle();

		expect(scrollBy).not.toHaveBeenCalled();
		expect(scrollY).toBe(960);

		// 抑止中に現在位置からアンカーを取り直しているため、解除後もその位置を基準に補正する
		suppressed = false;
		rowHeights.set('n8', 200);
		resizeObservers[0].resize(harness.listEl.value!.querySelector('[data-virtual-id="n8"]')!);
		await settle();

		expect(scrollBy).toHaveBeenCalledWith({ top: 100, behavior: 'instant' });
		expect(scrollY).toBe(1060);
	});

	test('removing the anchored item clears the anchor without throwing', async () => {
		const harness = await mountReady(makeIds(30));
		scrollTo(1000);
		await settle();

		harness.items.value = harness.items.value.filter(item => item.id !== 'n10');
		await settle();
		flushRaf();

		expect(harness.virtualList.rows.value.length).toBeGreaterThan(0);
	});

	test('renders at least five visible rows before and after tall rows', async () => {
		const ids = makeIds(40);
		for (const id of ids) rowHeights.set(id, 500);
		const harness = mountHarness(ids, { estimatedItemHeight: 500 });
		await settle();
		flushRaf();
		scrollTo(2500);
		await settle();

		const rows = harness.virtualList.rows.value;
		expect(rows[0].index).toBe(0);
		expect(rows[rows.length - 1].index).toBe(11);
		expect(rows.length).toBe(12);
		expect(harness.virtualList.visibleRange.value).toEqual({ start: 5, end: 7 });
	});

	test('keeps wider px overscan without adding five items on top of it', async () => {
		const harness = await mountReady(makeIds(40));
		scrollTo(1000);
		await settle();

		const rows = harness.virtualList.rows.value;
		expect(rows[0].index).toBe(2);
		expect(rows[rows.length - 1].index).toBe(25);
	});

	test('clamps overscan at the top, bottom and empty list', async () => {
		const harness = await mountReady(makeIds(40));
		scrollTo(0);
		await settle();
		expect(harness.virtualList.rows.value[0].index).toBe(0);

		scrollTo(100000);
		await settle();
		const rows = harness.virtualList.rows.value;
		expect(rows[rows.length - 1].index).toBe(39);
		expect(rows.length).toBe(MIN_OVERSCAN_ITEMS + 1);

		const empty = await mountReady([]);
		scrollTo(0);
		await settle();
		expect(empty.virtualList.rows.value).toEqual([]);
	});
});
