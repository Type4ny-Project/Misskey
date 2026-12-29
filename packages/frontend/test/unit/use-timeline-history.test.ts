/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { computed, ref, shallowRef } from 'vue';
import type { FetchNewerHistoryResult } from '@/utility/paginator.js';
import { useTimelineHistory } from '@/composables/use-timeline-history.js';
import { toHistoryItem } from '@/utility/timeline-history.js';

const source = (i: number) => ({ id: `n${i}`, createdAt: new Date(i).toISOString() });

function setup(options: { auto?: boolean; newer?: number; items?: number; older?: number; isDragging?: () => boolean } = {}) {
	// 既定は仮行200件 + 本体300件
	const newerCount = options.newer ?? 200;
	const itemCount = options.items ?? 300;
	const history = {
		newer: shallowRef(Array.from({ length: newerCount }, (_, i) => toHistoryItem(source(i)))),
		older: shallowRef(Array.from({ length: options.older ?? 0 }, (_, i) => toHistoryItem(source(newerCount + itemCount + i)))),
	};
	const items = shallowRef(Array.from({ length: itemCount }, (_, i) => source(newerCount + i)));
	const paginator = {
		items,
		fetchingOlder: ref(false),
		fetchingNewerHistory: ref(false),
		fetchOlderFailed: ref(false),
		canFetchOlder: ref(true),
		hasNewerHistory: ref(newerCount > 0),
		fetchOlder: vi.fn(async () => {}),
		fetchNewerHistory: vi.fn(async (): Promise<FetchNewerHistoryResult> => 'failed'),
		fetchHistoryAt: vi.fn(async (_id: string, _options: { signal: AbortSignal }): Promise<FetchNewerHistoryResult> => 'failed'),
	};
	const visibleRange = shallowRef({ start: 300, end: 305 });
	const rows = computed(() => [{ index: visibleRange.value.start }, { index: visibleRange.value.end - 1 }]);
	let allowed = true;
	const loader = useTimelineHistory({
		history,
		paginator,
		displayItems: computed(() => [...history.newer.value, ...items.value, ...history.older.value]),
		rows,
		visibleRange,
		auto: options.auto ?? true,
		canRun: () => allowed,
		isDraggingScrollbar: options.isDragging,
		keepAnchor: () => {},
	});
	return {
		loader,
		paginator,
		show: (start: number) => {
			visibleRange.value = { start, end: start + 5 };
			loader.evaluate();
		},
		block: () => {
			allowed = false;
			loader.evaluate();
		},
	};
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
	vi.useRealTimers();
});

describe('useTimelineHistory', () => {
	test('fetches the adjacent page near the boundary and does not retry a failure by itself', async () => {
		const { loader, paginator, show } = setup();
		show(220);
		await vi.advanceTimersByTimeAsync(0);
		show(210);
		await vi.advanceTimersByTimeAsync(1000);

		expect(paginator.fetchNewerHistory).toHaveBeenCalledTimes(1);
		expect(paginator.fetchHistoryAt).not.toHaveBeenCalled();
		loader.load();
		expect(paginator.fetchNewerHistory).toHaveBeenCalledTimes(2);
	});

	test('fetches a distant page only after scrolling stops when scrollend is unavailable', async () => {
		// happy-dom は onscrollend を持つので、未対応の環境を再現する
		let owner: object = window;
		while (!Object.hasOwn(owner, 'onscrollend')) owner = Object.getPrototypeOf(owner);
		const descriptor = Object.getOwnPropertyDescriptor(owner, 'onscrollend')!;
		Reflect.deleteProperty(owner, 'onscrollend');
		let context: ReturnType<typeof setup>;
		try {
			context = setup();
		} finally {
			Object.defineProperty(owner, 'onscrollend', descriptor);
		}
		const { loader, paginator, show } = context;
		loader.onScroll();
		show(20);
		await vi.advanceTimersByTimeAsync(80);
		loader.onScroll();
		show(60);
		await vi.advanceTimersByTimeAsync(80);
		expect(paginator.fetchHistoryAt).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(40);
		expect(paginator.fetchHistoryAt).toHaveBeenCalledTimes(1);
		expect(paginator.fetchHistoryAt.mock.calls[0][0]).toBe('n62');
		expect(loader.state.value).toBe('failed');
		expect(paginator.fetchNewerHistory).not.toHaveBeenCalled();
	});

	test('waits for scrollend instead of a pause where it is supported', async () => {
		const { loader, paginator, show } = setup();
		loader.onScroll();
		show(20);
		await vi.advanceTimersByTimeAsync(1000);
		expect(paginator.fetchHistoryAt).not.toHaveBeenCalled();

		loader.onScrollEnd();
		expect(paginator.fetchHistoryAt).toHaveBeenCalledTimes(1);
	});

	test('aborts a distant fetch when it can no longer apply', async () => {
		const { paginator, show, block } = setup();
		paginator.fetchHistoryAt.mockImplementation(() => new Promise(() => {}));
		show(20);
		await vi.advanceTimersByTimeAsync(120);
		const { signal } = paginator.fetchHistoryAt.mock.calls[0][1];
		expect(signal.aborted).toBe(false);
		block();
		expect(signal.aborted).toBe(true);
	});

	test('does not refetch trimmed older notes at the top until placeholders come close', async () => {
		const { paginator, show } = setup({ newer: 0, items: 30, older: 19 });
		show(0);
		await vi.advanceTimersByTimeAsync(1000);
		expect(paginator.fetchOlder).not.toHaveBeenCalled();

		// 表示範囲の末尾 (start + 5) から5件以内に仮行が入る
		show(21);
		await vi.advanceTimersByTimeAsync(120);
		expect(paginator.fetchOlder).toHaveBeenCalledTimes(1);
	});

	test('refetches older notes at the top when there are too few loaded notes', async () => {
		const { paginator, show } = setup({ newer: 0, items: 8, older: 19 });
		show(0);
		await vi.advanceTimersByTimeAsync(120);
		expect(paginator.fetchOlder).toHaveBeenCalledTimes(1);
	});

	test('does not prefetch both sides of a freshly fetched page', async () => {
		const { paginator, show } = setup({ newer: 100, items: 30, older: 100 });
		show(113);
		await vi.advanceTimersByTimeAsync(1000);
		expect(paginator.fetchNewerHistory).not.toHaveBeenCalled();
		expect(paginator.fetchOlder).not.toHaveBeenCalled();
	});

	test('fetches nothing while the scrollbar is held, then only the landing page', async () => {
		let dragging = true;
		const { loader, paginator, show } = setup({ newer: 700, isDragging: () => dragging });
		// 本体との境界の手前 (隣接ページの先読み範囲) で静止しても取得しない
		for (const start of [965, 700, 400, 100]) {
			loader.onScroll();
			show(start);
			loader.onScrollEnd();
			await vi.advanceTimersByTimeAsync(1000);
		}
		expect(paginator.fetchNewerHistory).not.toHaveBeenCalled();
		expect(paginator.fetchHistoryAt).not.toHaveBeenCalled();

		dragging = false;
		loader.evaluate();
		expect(paginator.fetchNewerHistory).not.toHaveBeenCalled();
		expect(paginator.fetchHistoryAt).toHaveBeenCalledTimes(1);
		expect(paginator.fetchHistoryAt.mock.calls[0][0]).toBe('n102');
	});

	test('prefetches immediately while scrolling by wheel', () => {
		const { paginator, show } = setup();
		show(295);
		show(290);
		expect(paginator.fetchNewerHistory).not.toHaveBeenCalled();
		for (let start = 285; start >= 230; start -= 5) show(start);
		expect(paginator.fetchNewerHistory).toHaveBeenCalledTimes(1);
	});

	test('discards an adjacent response that arrives after moving far away', async () => {
		const { paginator, show } = setup();
		let beforeApply: (() => boolean) | undefined;
		paginator.fetchNewerHistory.mockImplementation((...args: unknown[]) => {
			beforeApply = (args[0] as { beforeApply: () => boolean }).beforeApply;
			return new Promise(() => {});
		});
		show(220);
		await vi.advanceTimersByTimeAsync(120);
		expect(beforeApply!()).toBe(true);
		show(20);
		expect(beforeApply!()).toBe(false);
	});

	test('does not block the landing position when an abandoned adjacent fetch fails', async () => {
		const { loader, paginator, show } = setup();
		let finish!: (result: FetchNewerHistoryResult) => void;
		paginator.fetchNewerHistory.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
		show(220);
		await vi.advanceTimersByTimeAsync(120);
		show(20);
		finish('failed');
		await vi.advanceTimersByTimeAsync(120);

		expect(paginator.fetchHistoryAt).toHaveBeenCalledTimes(1);
		expect(loader.state.value).toBe('failed');
	});

	test('discards an older page that arrives after moving far away without blocking later fetches', async () => {
		const { loader, paginator, show } = setup({ newer: 0, items: 300, older: 200 });
		let applied: boolean | undefined;
		let finish!: () => void;
		paginator.fetchOlder.mockImplementation((...args: unknown[]) => new Promise<void>(resolve => {
			finish = () => {
				applied = (args[0] as { beforeApply: () => boolean }).beforeApply();
				resolve();
			};
		}));
		paginator.fetchHistoryAt.mockImplementation(() => new Promise(() => {}));
		show(280);
		await vi.advanceTimersByTimeAsync(120);
		show(450);
		await vi.advanceTimersByTimeAsync(120);
		finish();
		await vi.advanceTimersByTimeAsync(1000);

		expect(applied).toBe(false);
		expect(paginator.fetchHistoryAt).toHaveBeenCalledTimes(1);
		expect(loader.state.value).toBe('loading');
	});

	test('waits for the button when automatic loading is disabled', async () => {
		const { loader, paginator, show } = setup({ auto: false });
		show(20);
		await vi.advanceTimersByTimeAsync(1000);
		expect(paginator.fetchHistoryAt).not.toHaveBeenCalled();
		expect(loader.state.value).toBe('manual');

		loader.load();
		expect(paginator.fetchHistoryAt).toHaveBeenCalledTimes(1);
	});

	test('retries the latest fetch only while the boundary where it failed is visible', () => {
		const { loader, paginator, show } = setup({ older: 200 });
		const retryLatest = vi.fn();
		loader.fail(retryLatest);
		show(198);
		loader.load();
		expect(retryLatest).toHaveBeenCalledTimes(1);
		expect(paginator.fetchNewerHistory).not.toHaveBeenCalled();
		expect(paginator.fetchHistoryAt).not.toHaveBeenCalled();

		// 別の履歴へ移った後の再試行は、その場を読み直して先頭には戻さない
		for (const start of [20, 600]) {
			loader.fail(retryLatest);
			show(start);
			loader.load();
		}
		expect(retryLatest).toHaveBeenCalledTimes(1);
		expect(paginator.fetchHistoryAt.mock.calls.map(call => call[0])).toEqual(['n22', 'n602']);
	});

	test('reloads in place after an ordinary history failure', () => {
		const { loader, paginator, show } = setup();
		const retryLatest = vi.fn();
		loader.fail(retryLatest);
		loader.reset();
		loader.fail();
		show(198);
		loader.load();
		expect(retryLatest).not.toHaveBeenCalled();
		expect(paginator.fetchNewerHistory).toHaveBeenCalledTimes(1);
	});
});
