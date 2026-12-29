/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { afterEach, expect, test, vi } from 'vitest';
import { computed, ref } from 'vue';
import type { DirectiveBinding } from 'vue';
import type { MisskeyEntity } from '@/utility/paginator.js';
import MkPagination from '@/components/MkPagination.vue';
import { misskeyApi } from '@/utility/misskey-api.js';
import { Paginator } from '@/utility/paginator.js';

vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/preferences.js', () => ({ prefer: { s: {}, r: { enableInfiniteScroll: { value: true } } } }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/components/MkPaginationControl.vue', () => ({ default: {} }));
vi.mock('@/components/MkPullToRefresh.vue', () => ({ default: {} }));
vi.mock('@/components/MkButton.vue', async () => {
	const { defineComponent, h } = await import('vue');
	return {
		default: defineComponent({
			setup: (_, { slots }) => () => h('button', slots.default?.()),
		}),
	};
});

const api = vi.mocked(misskeyApi);
const rateLimitError = { status: 429, code: 'RATE_LIMIT_EXCEEDED' };

function page(id: string): MisskeyEntity[] {
	return [{ id, createdAt: '2026-01-01T00:00:00Z' }];
}

function notes(...ids: string[]): MisskeyEntity[] {
	return ids.map(id => ({ id, createdAt: '2026-01-01T00:00:00Z' }));
}

function notesRange(count: number): MisskeyEntity[] {
	return Array.from({ length: count }, (_, i) => ({
		id: String(count - i).padStart(4, '0'),
		createdAt: '2026-01-01T00:00:00Z',
	}));
}

afterEach(() => {
	cleanup();
	api.mockReset();
});

test.each(['newest', 'oldest'] as const)('MkPagination ignores a queued appearance callback after 429 and resumes after a manual retry (%s first)', async (order) => {
	api.mockResolvedValueOnce(page('04')).mockRejectedValueOnce(rateLimitError).mockResolvedValueOnce(page('03')).mockResolvedValueOnce(page('02'));
	const paginator = new Paginator('notes/search-by-tag', { order, params: { tag: 'test' } });
	const appear = vi.fn<(_element: HTMLElement, binding: DirectiveBinding<(() => void) | null>) => void>();
	const view = render(MkPagination, {
		props: { paginator, direction: order === 'oldest' ? 'up' : 'down' },
		global: {
			directives: { appear: { mounted: appear } },
			stubs: { MkLoading: true, MkError: true, MkResult: true },
		},
	});

	await view.findByRole('button');
	const loadOnAppear = appear.mock.lastCall?.[1].value;
	expect(loadOnAppear).toBeTypeOf('function');
	loadOnAppear?.();

	await waitFor(() => {
		expect(paginator.fetchOlderFailed.value).toBe(true);
		expect(appear.mock.lastCall?.[1].value).toBeNull();
	});
	// The throttled directive can still invoke the callback from the unmounted button.
	loadOnAppear?.();
	expect(api).toHaveBeenCalledTimes(2);
	await fireEvent.click(view.getByRole('button'));

	await waitFor(() => {
		expect(paginator.fetchOlderFailed.value).toBe(false);
		expect(appear.mock.lastCall?.[1].value).toBeTypeOf('function');
	});
	expect(api).toHaveBeenNthCalledWith(3, 'notes/search-by-tag', expect.objectContaining({ untilId: '04' }));
	appear.mock.lastCall?.[1].value?.();
	await waitFor(() => expect(paginator.items.value.map(item => item.id)).toEqual(
		order === 'oldest' ? ['02', '03', '04'] : ['04', '03', '02'],
	));
	expect(api).toHaveBeenNthCalledWith(4, 'notes/search-by-tag', expect.objectContaining({ untilId: '03' }));
});

test.each([
	{ method: 'fetchOlder', direction: 'older', loading: 'fetchingOlder', canFetch: 'canFetchOlder' },
	{ method: 'fetchNewer', direction: 'newer', loading: 'fetchingNewer', canFetch: 'canFetchNewer' },
] as const)('ignores a previous tab’s late 429 from $method', async ({ method, direction, loading, canFetch }) => {
	const tag = ref('old');
	const paginator = new Paginator('notes/search-by-tag', {
		computedParams: computed(() => ({ tag: tag.value })),
		initialDirection: direction,
	});
	const previousPage = Promise.withResolvers<MisskeyEntity[]>();
	const currentPage = Promise.withResolvers<MisskeyEntity[]>();
	api.mockResolvedValueOnce(page('02')).mockReturnValueOnce(previousPage.promise)
		.mockResolvedValueOnce(page('04')).mockReturnValueOnce(currentPage.promise);
	await paginator.init();
	const previousFetch = paginator[method]();

	tag.value = 'new';
	await paginator.reload();
	expect(paginator[loading].value).toBe(false);
	const currentFetch = paginator[method]();
	expect(api).toHaveBeenNthCalledWith(4, 'notes/search-by-tag', expect.objectContaining({ tag: 'new' }));

	previousPage.reject(rateLimitError);
	await previousFetch;
	expect(paginator.fetchOlderFailed.value).toBe(false);
	expect(paginator[loading].value).toBe(true);
	expect(paginator[canFetch].value).toBe(true);
	expect(paginator.items.value).toEqual(page('04'));

	currentPage.resolve(page(direction === 'older' ? '03' : '05'));
	await currentFetch;
	expect(paginator[loading].value).toBe(false);
	expect(paginator.items.value.map(item => item.id)).toEqual(direction === 'older' ? ['04', '03'] : ['05', '04']);
});

test.each(['fetchOlder', 'fetchNewer'] as const)('ignores a successful %s response from a previous tab', async (method) => {
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	const previousPage = Promise.withResolvers<MisskeyEntity[]>();
	api.mockResolvedValueOnce(page('02')).mockReturnValueOnce(previousPage.promise).mockResolvedValueOnce(page('04'));
	await paginator.init();
	const previousFetch = method === 'fetchNewer' ? paginator.fetchNewer({ toQueue: true }) : paginator.fetchOlder();
	await paginator.reload();

	previousPage.resolve(page('03'));
	await previousFetch;
	expect(paginator.items.value).toEqual(page('04'));
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
});

test('trimNewer keeps the live edge for polling and restores adjacent newer history without gaps', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	expect(paginator.items.value.map(item => item.id)).toEqual(['0005', '0004', '0003', '0002', '0001']);

	expect(paginator.trimNewer(3)).toBe(3);
	expect(paginator.items.value.map(item => item.id)).toEqual(['0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(true);

	// 新しい側を切り離していても、ライブ更新の取得は実際の最新を sinceId に使い、必ずキューへ入れる
	api.mockResolvedValueOnce(notes('0006'));
	await paginator.fetchNewer();
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ sinceId: '0005' }));
	expect(paginator.items.value.map(item => item.id)).toEqual(['0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);

	// 履歴の復元は items の最新境界を sinceId に使い、キューと重複させない
	api.mockResolvedValueOnce(notes('0003', '0004', '0005'));
	const beforeApply = vi.fn(() => {
		expect(paginator.items.value.map(item => item.id)).toEqual(['0002', '0001']);
	});
	await expect(paginator.fetchNewerHistory({ beforeApply })).resolves.toBe('ok');
	expect(beforeApply).toHaveBeenCalledOnce();
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ sinceId: '0002' }));
	expect(paginator.items.value.map(item => item.id)).toEqual(['0005', '0004', '0003', '0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(false);

	// 復元後はキューを繋いでも欠落しない
	paginator.releaseQueue();
	expect(paginator.items.value.map(item => item.id)).toEqual(['0006', '0005', '0004', '0003', '0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
});

test('fetchNewerHistory restores newer history page by page until the live edge', async () => {
	api.mockResolvedValueOnce(notesRange(40));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	expect(paginator.trimNewer(35)).toBe(35);
	expect(paginator.items.value[0].id).toBe('0005');
	expect(paginator.hasNewerHistory.value).toBe(true);

	const firstPage = Array.from({ length: 30 }, (_, i) => String(i + 6).padStart(4, '0'));
	api.mockResolvedValueOnce(notes(...firstPage));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ sinceId: '0005', limit: 30 }));
	expect(paginator.items.value[0].id).toBe('0035');
	expect(paginator.hasNewerHistory.value).toBe(true);

	api.mockResolvedValueOnce(notes('0036', '0037', '0038', '0039', '0040'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ sinceId: '0035' }));
	expect(paginator.items.value.map(item => item.id)).toEqual(Array.from({ length: 40 }, (_, i) => String(40 - i).padStart(4, '0')));
	expect(paginator.hasNewerHistory.value).toBe(false);
	expect(api).toHaveBeenCalledTimes(3);
});

test('fetchNewerHistory keeps live notes newer than the cut target in the queue in order', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);
	paginator.enqueue(notes('0006')[0] as Parameters<typeof paginator.enqueue>[0]);

	api.mockResolvedValueOnce(notes('0004', '0005', '0006', '0007', '0008'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(paginator.items.value.map(item => item.id)).toEqual(['0005', '0004', '0003', '0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(3);

	paginator.releaseQueue();
	expect(paginator.items.value.map(item => item.id)).toEqual(['0008', '0007', '0006', '0005', '0004', '0003', '0002', '0001']);
});

test('fetchNewerHistory does not put live notes into items while history is still missing', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(3);

	api.mockResolvedValueOnce(notes('0004', '0007'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(paginator.items.value.map(item => item.id)).toEqual(['0004', '0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(true);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);

	// 履歴が繋がるまではキューだけを接続しない
	paginator.releaseQueue();
	expect(paginator.items.value.map(item => item.id)).toEqual(['0004', '0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);
});

test('fetchNewerHistory treats live-only additions consistently with queued-only responses', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	api.mockResolvedValueOnce(notes('0007'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(paginator.items.value.map(item => item.id)).toEqual(['0003', '0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);
	expect(paginator.hasNewerHistory.value).toBe(false);

	paginator.releaseQueue();
	expect(paginator.items.value.map(item => item.id)).toEqual(['0007', '0003', '0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
});

test('fetchNewerHistory ignores responses containing only notes older than the current sinceId', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	api.mockResolvedValueOnce(notes('0002', '0001'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('failed');
	expect(api).toHaveBeenCalledTimes(2);
	expect(paginator.items.value.map(item => item.id)).toEqual(['0003', '0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
	expect(paginator.hasNewerHistory.value).toBe(true);
});

test('fetchNewerHistory excludes items already in the new-note queue', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);
	paginator.enqueue(notes('0006')[0] as Parameters<typeof paginator.enqueue>[0]);

	// 降順応答・レスポンス内重複・既存アイテム・キュー重複をまとめて除外する
	api.mockResolvedValueOnce(notes('0006', '0005', '0005', '0004', '0004', '0003'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(paginator.items.value.map(item => item.id)).toEqual(['0005', '0004', '0003', '0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);

	paginator.releaseQueue();
	expect(paginator.items.value.map(item => item.id)).toEqual(['0006', '0005', '0004', '0003', '0002', '0001']);
});

test('fetchNewerHistory moves queued notes in the fetched history range back into items and keeps newer live notes queued', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	expect(paginator.trimNewer(3)).toBe(3);
	expect(paginator.items.value.map(item => item.id)).toEqual(['0002', '0001']);

	// 遅延して届いた新着通知と、さらに新しい新着をキューに保持する
	paginator.prepend(notes('0003')[0] as Parameters<typeof paginator.prepend>[0]);
	paginator.enqueue(notes('0006')[0] as Parameters<typeof paginator.enqueue>[0]);
	expect(paginator.queuedAheadItemsCount.value).toBe(2);

	api.mockResolvedValueOnce(notes('0003', '0004', '0005'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ sinceId: '0002' }));
	expect(paginator.items.value.map(item => item.id)).toEqual(['0005', '0004', '0003', '0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(false);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);

	paginator.releaseQueue();
	expect(paginator.items.value.map(item => item.id)).toEqual(['0006', '0005', '0004', '0003', '0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
});

test('fetchNewerHistory stops when only already-known queued notes are returned', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);
	for (let i = 6; i <= 35; i++) {
		paginator.enqueue(notes(String(i).padStart(4, '0'))[0] as Parameters<typeof paginator.enqueue>[0]);
	}

	api.mockResolvedValueOnce(notes(...Array.from({ length: 30 }, (_, i) => String(i + 6).padStart(4, '0'))));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(paginator.items.value.map(item => item.id)).toEqual(['0003', '0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(false);
});

test('fetchNewerHistory leaves items untouched when beforeApply cancels applying', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	api.mockResolvedValueOnce(notes('0005', '0004'));
	await expect(paginator.fetchNewerHistory({ beforeApply: () => false })).resolves.toBe('cancelled');
	expect(paginator.fetchingNewerHistory.value).toBe(false);
	expect(paginator.items.value.map(item => item.id)).toEqual(['0003', '0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(true);
});

test('fetchNewerHistory keeps the gap when an empty response cannot reach the target', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	api.mockResolvedValueOnce([]).mockResolvedValueOnce(notes('0005'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('failed');
	expect(paginator.fetchingNewerHistory.value).toBe(false);
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', { tag: 'test', limit: 1 });
	expect(paginator.items.value.map(item => item.id)).toEqual(['0003', '0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(true);
});

test('fetchNewerHistory clears the gap when the latest note is already reached after an empty response', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);
	paginator.enqueue(notes('0006')[0] as Parameters<typeof paginator.enqueue>[0]);

	api.mockResolvedValueOnce([]).mockResolvedValueOnce(notes('0003'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', { tag: 'test', limit: 1 });
	expect(paginator.items.value.map(item => item.id)).toEqual(['0003', '0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(false);

	paginator.releaseQueue();
	expect(paginator.items.value.map(item => item.id)).toEqual(['0006', '0003', '0002', '0001']);
});

test('fetchNewerHistory fails when the latest note check fails after an empty response', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	api.mockResolvedValueOnce([]).mockRejectedValueOnce(rateLimitError);
	await expect(paginator.fetchNewerHistory()).resolves.toBe('failed');
	expect(paginator.fetchingNewerHistory.value).toBe(false);
	expect(paginator.items.value.map(item => item.id)).toEqual(['0003', '0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(true);
});

test('discards a latest note check that becomes stale after trim', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	const pendingLatest = Promise.withResolvers<MisskeyEntity[]>();
	api.mockResolvedValueOnce([]).mockReturnValueOnce(pendingLatest.promise);
	const fetch = paginator.fetchNewerHistory();
	await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', { tag: 'test', limit: 1 });

	expect(paginator.trimNewer(1)).toBe(1);
	pendingLatest.resolve(notes('0003'));
	await expect(fetch).resolves.toBe('stale');
	expect(paginator.fetchingNewerHistory.value).toBe(false);
	expect(paginator.items.value.map(item => item.id)).toEqual(['0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(true);
});

test('discards a latest note check that becomes stale after reload', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	const pendingLatest = Promise.withResolvers<MisskeyEntity[]>();
	api.mockResolvedValueOnce([]).mockReturnValueOnce(pendingLatest.promise);
	const fetch = paginator.fetchNewerHistory();
	await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
	api.mockResolvedValueOnce(notes('0009', '0008'));
	await paginator.reload();
	pendingLatest.resolve(notes('0003'));
	await expect(fetch).resolves.toBe('stale');
	expect(paginator.items.value.map(item => item.id)).toEqual(['0009', '0008']);
	expect(paginator.hasNewerHistory.value).toBe(false);
});

test('the new-note queue does not contain duplicate items', async () => {
	api.mockResolvedValueOnce(notes('0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();

	paginator.enqueue(notes('0003')[0] as Parameters<typeof paginator.enqueue>[0]);
	paginator.enqueue(notes('0003')[0] as Parameters<typeof paginator.enqueue>[0]);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);

	api.mockResolvedValueOnce(notes('0003', '0004'));
	await paginator.fetchNewer({ toQueue: true });
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ sinceId: '0003' }));
	expect(paginator.queuedAheadItemsCount.value).toBe(2);

	paginator.releaseQueue();
	expect(paginator.items.value.map(item => item.id)).toEqual(['0004', '0003', '0002', '0001']);
});

test('discards a history response invalidated by another trimNewer', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	const pending = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(pending.promise);
	const fetch = paginator.fetchNewerHistory();
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ sinceId: '0003' }));

	expect(paginator.trimNewer(1)).toBe(1);
	pending.resolve(notes('0004', '0005'));
	await expect(fetch).resolves.toBe('stale');
	expect(paginator.items.value.map(item => item.id)).toEqual(['0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(true);

	api.mockResolvedValueOnce(notes('0003', '0004', '0005'));
	await expect(paginator.fetchNewerHistory()).resolves.toBe('ok');
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ sinceId: '0002' }));
	expect(paginator.items.value.map(item => item.id)).toEqual(['0005', '0004', '0003', '0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(false);
});

test('ignores a stale history response from before a reload', async () => {
	api.mockResolvedValueOnce(notes('0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	const pending = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(pending.promise);
	const fetch = paginator.fetchNewerHistory();
	api.mockResolvedValueOnce(notes('0009', '0008'));
	await paginator.reload();

	pending.resolve(notes('0003', '0004'));
	await expect(fetch).resolves.toBe('stale');
	expect(paginator.items.value.map(item => item.id)).toEqual(['0009', '0008']);
	expect(paginator.hasNewerHistory.value).toBe(false);
});

test('stale history response after reload does not clear a new in-flight fetch', async () => {
	api.mockResolvedValueOnce(notes('0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(2);

	const oldPending = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(oldPending.promise);
	const oldFetch = paginator.fetchNewerHistory();
	expect(paginator.fetchingNewerHistory.value).toBe(true);

	api.mockResolvedValueOnce(notes('0009', '0008'));
	await paginator.reload();
	expect(paginator.fetchingNewerHistory.value).toBe(false);

	paginator.trimNewer(1);
	const newPending = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(newPending.promise);
	const newFetch = paginator.fetchNewerHistory();
	expect(paginator.fetchingNewerHistory.value).toBe(true);

	oldPending.resolve(notes('0003', '0004'));
	await expect(oldFetch).resolves.toBe('stale');
	expect(paginator.fetchingNewerHistory.value).toBe(true);

	newPending.resolve(notes('0009'));
	await expect(newFetch).resolves.toBe('ok');
	expect(paginator.fetchingNewerHistory.value).toBe(false);
});

test('fetchOlder discards a response whose original tail boundary was cut off by trim and can refetch', async () => {
	api.mockResolvedValueOnce(notesRange(40));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();

	const pending = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(pending.promise);
	const fetch = paginator.fetchOlder();
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ untilId: '0001' }));

	// prepend による 30 件 trim で元の末尾境界 0001 が切り離される
	paginator.prepend(notes('0041')[0] as Parameters<typeof paginator.prepend>[0]);
	expect(paginator.items.value).toHaveLength(30);
	expect(paginator.items.value.at(-1)?.id).toBe('0012');

	pending.resolve(notes('0000'));
	await fetch;
	expect(paginator.items.value.map(item => item.id)).toEqual(Array.from({ length: 30 }, (_, i) => String(41 - i).padStart(4, '0')));
	expect(paginator.fetchingOlder.value).toBe(false);
	expect(paginator.fetchOlderFailed.value).toBe(false);
	expect(paginator.canFetchOlder.value).toBe(true);

	api.mockResolvedValueOnce(notes('0011', '0010'));
	await paginator.fetchOlder();
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ untilId: '0012' }));
	expect(paginator.items.value.slice(-2).map(item => item.id)).toEqual(['0011', '0010']);
});

test('fetchOlder still applies a response after a normal item removal', async () => {
	api.mockResolvedValueOnce(notes('0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();

	const pending = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(pending.promise);
	const fetch = paginator.fetchOlder();
	paginator.removeItem('0002');
	pending.resolve(notes('0000'));
	await fetch;
	expect(paginator.items.value.map(item => item.id)).toEqual(['0004', '0003', '0001', '0000']);
});

test('trimOlder discards oldest items and fetchOlder re-fetches them', async () => {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();

	expect(paginator.trimOlder(2)).toBe(2);
	expect(paginator.items.value.map(item => item.id)).toEqual(['0005', '0004', '0003']);
	expect(paginator.canFetchOlder.value).toBe(true);

	api.mockResolvedValueOnce(notes('0002', '0001'));
	await paginator.fetchOlder();
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ untilId: '0003' }));
	expect(paginator.items.value.map(item => item.id)).toEqual(['0005', '0004', '0003', '0002', '0001']);
});

test('prepend and releaseQueue keep the existing 30-item trim', async () => {
	api.mockResolvedValueOnce(notesRange(40)).mockResolvedValueOnce(notesRange(40));
	const prepended = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	const released = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await prepended.init();
	await released.init();

	prepended.prepend(notes('0041')[0] as Parameters<typeof prepended.prepend>[0]);
	expect(prepended.items.value).toHaveLength(30);
	expect(prepended.items.value[0].id).toBe('0041');

	released.enqueue(notes('0041')[0] as Parameters<typeof released.enqueue>[0]);
	released.releaseQueue();
	expect(released.items.value).toHaveLength(30);
	expect(released.items.value[0].id).toBe('0041');
});

test.each([
	{ mode: 'offsetMode', options: { offsetMode: true } },
	{ mode: 'noPaging', options: { noPaging: true } },
] as const)('sliding window helpers are inert in $mode mode', async ({ options }) => {
	api.mockResolvedValueOnce(notes('0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' }, ...options });
	await paginator.init();

	expect(paginator.trimNewer(1)).toBe(0);
	expect(paginator.trimOlder(1)).toBe(0);
	expect(paginator.hasNewerHistory.value).toBe(false);
	await expect(paginator.fetchNewerHistory()).resolves.toBe('stale');
	expect(api).toHaveBeenCalledTimes(1);
});

test.each(['resolve', 'reject'] as const)('ignores a stale init when the previous request completes with %s', async (settle) => {
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	const previousPage = Promise.withResolvers<MisskeyEntity[]>();
	const currentPage = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(previousPage.promise).mockReturnValueOnce(currentPage.promise);
	const previousInit = paginator.init();
	const currentInit = paginator.reload();

	if (settle === 'resolve') {
		previousPage.resolve(page('02'));
	} else {
		previousPage.reject(rateLimitError);
	}
	await previousInit;
	expect(paginator.fetching.value).toBe(true);
	expect(paginator.error.value).toBe(false);
	expect(paginator.items.value).toEqual([]);

	currentPage.resolve(page('04'));
	await currentInit;
	expect(paginator.fetching.value).toBe(false);
	expect(paginator.items.value).toEqual(page('04'));
});
