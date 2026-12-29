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

async function setupSeparatedPaginator(trimCount = 3) {
	api.mockResolvedValueOnce(notes('0005', '0004', '0003', '0002', '0001'));
	const paginator = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await paginator.init();
	paginator.trimNewer(trimCount);
	return paginator;
}

type TestPaginator = Awaited<ReturnType<typeof setupSeparatedPaginator>>;
function enqueueNote(paginator: TestPaginator, id: string): void {
	paginator.enqueue(notes(id)[0] as Parameters<TestPaginator['enqueue']>[0]);
}
function prependNote(paginator: TestPaginator, id: string): void {
	paginator.prepend(notes(id)[0] as Parameters<TestPaginator['prepend']>[0]);
}
const ids = (paginator: TestPaginator) => paginator.items.value.map(item => item.id);
function startRefresh(
	paginator: TestPaginator,
	response: MisskeyEntity[] | Promise<MisskeyEntity[]>,
	beforeApply = Promise.withResolvers<boolean>(),
) {
	if (response instanceof Promise) api.mockReturnValueOnce(response);
	else api.mockResolvedValueOnce(response);
	const called = Promise.withResolvers<void>();
	const beforeApplySpy = vi.fn(() => {
		called.resolve();
		return beforeApply.promise;
	});
	const refresh = paginator.refreshNewest({ beforeApply: beforeApplySpy });
	return { refresh, beforeApply, beforeApplySpy, beforeApplyCalled: called.promise };
}

test('refreshNewest cancels on a normal list or during initial fetch without changing state', async () => {
	api.mockResolvedValueOnce(notes('0002', '0001'));
	const normal = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	await normal.init();
	const beforeApply = vi.fn(async () => true);
	await expect(normal.refreshNewest({ beforeApply })).resolves.toBe('cancelled');
	expect(ids(normal)).toEqual(['0002', '0001']);
	expect(beforeApply).not.toHaveBeenCalled();

	const pending = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(pending.promise);
	const initializing = new Paginator('notes/search-by-tag', { params: { tag: 'test' } });
	const init = initializing.init();
	await expect(initializing.refreshNewest({ beforeApply })).resolves.toBe('cancelled');
	expect(initializing.fetching.value).toBe(true);
	expect(api).toHaveBeenCalledTimes(2);
	pending.resolve(notes('0004', '0003'));
	await init;
	expect(ids(initializing)).toEqual(['0004', '0003']);
	expect(beforeApply).not.toHaveBeenCalled();
});

test('refreshNewest returns cancelled without requesting when signal is already aborted', async () => {
	const paginator = await setupSeparatedPaginator();
	enqueueNote(paginator, '0006');
	const controller = new AbortController();
	controller.abort();
	const beforeApply = vi.fn(async () => true);

	await expect(paginator.refreshNewest({ beforeApply, signal: controller.signal })).resolves.toBe('cancelled');
	expect(api).toHaveBeenCalledTimes(1);
	expect(beforeApply).not.toHaveBeenCalled();
	expect(ids(paginator)).toEqual(['0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);
	expect(paginator.hasNewerHistory.value).toBe(true);
});

test('refreshNewest cancels when signal aborts during fetch without changing state or generation', async () => {
	const paginator = await setupSeparatedPaginator();
	enqueueNote(paginator, '0006');
	const controller = new AbortController();
	const pending = Promise.withResolvers<MisskeyEntity[]>();
	const beforeApply = vi.fn(async () => true);
	api.mockReturnValueOnce(pending.promise);
	const refresh = paginator.refreshNewest({ beforeApply, signal: controller.signal });
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', {
		tag: 'test',
		limit: 15,
		allowPartial: true,
	}, undefined, controller.signal);

	controller.abort();
	pending.reject(new Error('aborted'));
	await expect(refresh).resolves.toBe('cancelled');
	expect(beforeApply).not.toHaveBeenCalled();
	expect(ids(paginator)).toEqual(['0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);
	expect(paginator.hasNewerHistory.value).toBe(true);
	expect(paginator.fetching.value).toBe(false);

	api.mockResolvedValueOnce(notes('0000'));
	await paginator.fetchOlder();
	expect(ids(paginator)).toEqual(['0002', '0001', '0000']);
});

test('refreshNewest cancels when signal aborts while awaiting beforeApply without changing state or generation', async () => {
	const paginator = await setupSeparatedPaginator();
	enqueueNote(paginator, '0006');
	const controller = new AbortController();
	const pending = Promise.withResolvers<MisskeyEntity[]>();
	const beforeApply = Promise.withResolvers<boolean>();
	const called = Promise.withResolvers<void>();
	api.mockReturnValueOnce(pending.promise);
	const refresh = paginator.refreshNewest({
		signal: controller.signal,
		beforeApply: () => {
			called.resolve();
			return beforeApply.promise;
		},
	});
	pending.resolve(notes('0010', '0009'));
	await called.promise;
	controller.abort();
	beforeApply.resolve(true);

	await expect(refresh).resolves.toBe('cancelled');
	expect(ids(paginator)).toEqual(['0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(1);
	expect(paginator.hasNewerHistory.value).toBe(true);

	api.mockResolvedValueOnce(notes('0000'));
	await paginator.fetchOlder();
	expect(ids(paginator)).toEqual(['0002', '0001', '0000']);
});

test('refreshNewest fetches the newest page with init conditions and replaces the old range after beforeApply', async () => {
	const paginator = await setupSeparatedPaginator();
	const pending = Promise.withResolvers<MisskeyEntity[]>();
	const { refresh, beforeApply, beforeApplyCalled } = startRefresh(paginator, pending.promise);
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', {
		tag: 'test',
		limit: 15,
		allowPartial: true,
	}, undefined, undefined);
	// 取得中は既存表示とキューを変更しない
	expect(ids(paginator)).toEqual(['0002', '0001']);
	expect(paginator.fetching.value).toBe(false);
	expect(paginator.fetchingOlder.value).toBe(false);
	expect(paginator.fetchingNewer.value).toBe(false);
	expect(paginator.fetchingNewerHistory.value).toBe(false);

	pending.resolve(notes('0010', '0009', '0008'));
	await beforeApplyCalled;
	// beforeApply 待機中も既存表示は古いまま
	expect(ids(paginator)).toEqual(['0002', '0001']);
	expect(paginator.hasNewerHistory.value).toBe(true);

	beforeApply.resolve(true);
	await expect(refresh).resolves.toBe('ok');
	expect(ids(paginator)).toEqual(['0010', '0009', '0008']);
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
	expect(paginator.hasNewerHistory.value).toBe(false);
	expect(paginator.canFetchOlder.value).toBe(true);
	expect(paginator.fetchingOlder.value).toBe(false);
	expect(paginator.fetchingNewer.value).toBe(false);
	expect(paginator.fetchingNewerHistory.value).toBe(false);
});

test('refreshNewest prepends only live notes newer than the API page and ignores older queue items', async () => {
	const paginator = await setupSeparatedPaginator();
	enqueueNote(paginator, '0006');
	const pending = Promise.withResolvers<MisskeyEntity[]>();
	const { refresh, beforeApply, beforeApplyCalled } = startRefresh(paginator, pending.promise);

	enqueueNote(paginator, '0011');
	pending.resolve(notes('0010', '0009', '0008'));
	await beforeApplyCalled;
	prependNote(paginator, '0012');
	api.mockResolvedValueOnce(notes('0013'));
	await paginator.fetchNewer();
	expect(ids(paginator)).toEqual(['0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(4);

	beforeApply.resolve(true);
	await expect(refresh).resolves.toBe('ok');
	expect(ids(paginator)).toEqual(['0013', '0012', '0011', '0010', '0009', '0008']);
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
	expect(paginator.hasNewerHistory.value).toBe(false);
});

test('refreshNewest trims many live arrivals to MAX_ITEMS and can fetch the rest with fetchOlder', async () => {
	const paginator = await setupSeparatedPaginator();
	const pending = Promise.withResolvers<MisskeyEntity[]>();
	const { refresh, beforeApply, beforeApplyCalled } = startRefresh(paginator, pending.promise);
	pending.resolve(notes('0100', '0099'));
	await beforeApplyCalled;
	for (let i = 101; i <= 135; i++) enqueueNote(paginator, String(i).padStart(4, '0'));

	beforeApply.resolve(true);
	await expect(refresh).resolves.toBe('ok');
	expect(ids(paginator)).toHaveLength(30);
	expect(ids(paginator)[0]).toBe('0135');
	expect(ids(paginator).at(-1)).toBe('0106');
	expect(paginator.canFetchOlder.value).toBe(true);

	api.mockResolvedValueOnce(notes('0105', '0104'));
	await paginator.fetchOlder();
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ untilId: '0106' }));
	expect(ids(paginator).slice(-2)).toEqual(['0105', '0104']);
});

test('refreshNewest uses live arrivals during the wait on an empty page, excludes the old queue and can fetch older', async () => {
	const paginator = await setupSeparatedPaginator();
	enqueueNote(paginator, '0006');
	const pending = Promise.withResolvers<MisskeyEntity[]>();
	const { refresh, beforeApply, beforeApplyCalled } = startRefresh(paginator, pending.promise);
	pending.resolve([]);
	await beforeApplyCalled;
	prependNote(paginator, '0020');
	enqueueNote(paginator, '0019');

	beforeApply.resolve(true);
	await expect(refresh).resolves.toBe('ok');
	expect(ids(paginator)).toEqual(['0020', '0019']);
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
	expect(paginator.hasNewerHistory.value).toBe(false);
	expect(paginator.canFetchOlder.value).toBe(true);

	api.mockResolvedValueOnce(notes('0018'));
	await paginator.fetchOlder();
	expect(api).toHaveBeenLastCalledWith('notes/search-by-tag', expect.objectContaining({ untilId: '0019' }));
	expect(ids(paginator)).toEqual(['0020', '0019', '0018']);
});

test('refreshNewest fails on API error and keeps the current display and queue', async () => {
	const paginator = await setupSeparatedPaginator();
	enqueueNote(paginator, '0006');
	const pending = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(pending.promise);
	const beforeApply = vi.fn(async () => true);
	const refresh = paginator.refreshNewest({ beforeApply });
	enqueueNote(paginator, '0007');
	pending.reject(rateLimitError);

	await expect(refresh).resolves.toBe('failed');
	expect(beforeApply).not.toHaveBeenCalled();
	expect(ids(paginator)).toEqual(['0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(2);
	expect(paginator.hasNewerHistory.value).toBe(true);
	expect(paginator.fetching.value).toBe(false);
});

test('refreshNewest cancels without touching state when beforeApply returns false', async () => {
	const paginator = await setupSeparatedPaginator();
	enqueueNote(paginator, '0006');
	const pending = Promise.withResolvers<MisskeyEntity[]>();
	const { refresh, beforeApply, beforeApplyCalled } = startRefresh(paginator, pending.promise);
	pending.resolve(notes('0010', '0009'));
	await beforeApplyCalled;
	enqueueNote(paginator, '0007');
	beforeApply.resolve(false);

	await expect(refresh).resolves.toBe('cancelled');
	expect(ids(paginator)).toEqual(['0002', '0001']);
	expect(paginator.queuedAheadItemsCount.value).toBe(2);
	expect(paginator.hasNewerHistory.value).toBe(true);
	expect(paginator.fetchingNewerHistory.value).toBe(false);
});

test.each(['duringFetch', 'duringBeforeApply'] as const)('refreshNewest cancels when generation changes %s', async (timing) => {
	const paginator = await setupSeparatedPaginator();
	const pending = Promise.withResolvers<MisskeyEntity[]>();
	const { refresh, beforeApply, beforeApplySpy, beforeApplyCalled } = startRefresh(paginator, pending.promise);

	if (timing === 'duringFetch') {
		api.mockResolvedValueOnce(notes('0020', '0019'));
		await paginator.reload();
		pending.resolve(notes('0010', '0009'));
		await expect(refresh).resolves.toBe('cancelled');
		expect(beforeApplySpy).not.toHaveBeenCalled();
	} else {
		pending.resolve(notes('0010', '0009'));
		await beforeApplyCalled;
		api.mockResolvedValueOnce(notes('0020', '0019'));
		await paginator.reload();
		beforeApply.resolve(true);
		await expect(refresh).resolves.toBe('cancelled');
	}

	expect(ids(paginator)).toEqual(['0020', '0019']);
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
	expect(paginator.hasNewerHistory.value).toBe(false);
});

test('refreshNewest cancels an older concurrent refresh when called repeatedly', async () => {
	const paginator = await setupSeparatedPaginator();
	const firstApi = Promise.withResolvers<MisskeyEntity[]>();
	const first = startRefresh(paginator, firstApi.promise);
	firstApi.resolve(notes('0010', '0009'));
	await first.beforeApplyCalled;

	const secondApi = Promise.withResolvers<MisskeyEntity[]>();
	const second = startRefresh(paginator, secondApi.promise);
	secondApi.resolve(notes('0020', '0019'));
	await second.beforeApplyCalled;
	second.beforeApply.resolve(true);
	await expect(second.refresh).resolves.toBe('ok');
	expect(ids(paginator)).toEqual(['0020', '0019']);

	first.beforeApply.resolve(true);
	await expect(first.refresh).resolves.toBe('cancelled');
	expect(ids(paginator)).toEqual(['0020', '0019']);
});

test('refreshNewest ignores in-flight older, newer and history responses after applying', async () => {
	const paginator = await setupSeparatedPaginator(2);
	const olderPending = Promise.withResolvers<MisskeyEntity[]>();
	const newerPending = Promise.withResolvers<MisskeyEntity[]>();
	const historyPending = Promise.withResolvers<MisskeyEntity[]>();
	api.mockReturnValueOnce(olderPending.promise)
		.mockReturnValueOnce(newerPending.promise)
		.mockReturnValueOnce(historyPending.promise);
	const olderFetch = paginator.fetchOlder();
	const newerFetch = paginator.fetchNewer({ toQueue: true });
	const historyFetch = paginator.fetchNewerHistory();

	api.mockResolvedValueOnce(notes('0020', '0019'));
	await expect(paginator.refreshNewest({ beforeApply: async () => true })).resolves.toBe('ok');
	expect(ids(paginator)).toEqual(['0020', '0019']);

	olderPending.resolve(notes('0000'));
	newerPending.resolve(notes('0021'));
	historyPending.resolve(notes('0004', '0005'));
	await olderFetch;
	await newerFetch;
	await expect(historyFetch).resolves.toBe('stale');
	expect(ids(paginator)).toEqual(['0020', '0019']);
	expect(paginator.queuedAheadItemsCount.value).toBe(0);
	expect(paginator.fetchingOlder.value).toBe(false);
	expect(paginator.fetchingNewer.value).toBe(false);
	expect(paginator.fetchingNewerHistory.value).toBe(false);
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
