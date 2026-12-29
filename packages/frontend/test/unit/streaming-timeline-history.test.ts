/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { defineComponent, h, nextTick } from 'vue';
import { preferState } from '../setup.unit.js';
import { globalEvents } from '@/events.js';
import MkStreamingNotesTimeline from '@/components/MkStreamingNotesTimeline.vue';

const mocks = vi.hoisted(() => ({ misskeyApi: vi.fn(), emitNote: null as ((note: unknown) => void) | null, store: { s: { realtimeMode: true } } }));

vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: mocks.misskeyApi }));
vi.mock('@/stream.js', () => ({
	useStream: () => ({
		useChannel: (name: string) => ({
			on: (event: string, cb: (note: unknown) => void) => {
				if (name === 'homeTimeline' && event === 'note') mocks.emitNote = cb;
			},
			dispose: vi.fn(),
		}),
	}),
}));
vi.mock('@/store.js', () => ({ store: mocks.store }));
vi.mock('@/utility/sound.js', () => ({ playMisskeySfx: vi.fn(), playMisskeySfxFile: vi.fn(), isAudioContextInitialized: () => false, isMute: () => false }));
vi.mock('@/components/MkNote.vue', () => ({ default: { props: ['note'], template: '<div data-testid="note">{{ note.id }}</div>' } }));

// 推定高さ (150px) と区別できる実測値にする
const ROW = 200;
const VIEWPORT = 800;
const PREF_KEYS = ['animation', 'experimental.enableTimelineVirtualScroll', 'enableInfiniteScroll', 'enablePullToRefresh'];
const originalState = Object.fromEntries(PREF_KEYS.map(key => [key, preferState[key]]));

type Query = { limit: number; untilId?: string; sinceId?: string; untilDate?: number; sinceDate?: number; };

// 新しい順。index 0 が最新
const DB = Array.from({ length: 600 }, (_, i) => ({
	id: `n${String(600 - i).padStart(4, '0')}`,
	createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 600 - i)).toISOString(),
	userId: 'u',
}));

// 初期データより後に投稿されたノート (新しい順)
let posted: typeof DB = [];

async function fakeApi(_endpoint: string, q: Query) {
	const matched = [...posted, ...DB].filter(n =>
		(q.untilId == null || n.id < q.untilId) &&
		(q.sinceId == null || n.id > q.sinceId) &&
		(q.untilDate == null || Date.parse(n.createdAt) < q.untilDate) &&
		(q.sinceDate == null || Date.parse(n.createdAt) > q.sinceDate));
	const ascending = (q.sinceId != null || q.sinceDate != null) && q.untilId == null && q.untilDate == null;
	return (ascending ? matched.toReversed() : matched).slice(0, q.limit).map(n => ({ ...n }));
}

let rafCallbacks: FrameRequestCallback[] = [];
const restores: (() => void)[] = [];

// setup.unit.ts のグローバルスタブは残し、ここで差し替えたものだけを元の状態に戻す
function override(target: object, key: string, descriptor: PropertyDescriptor) {
	const original = Object.getOwnPropertyDescriptor(target, key);
	Object.defineProperty(target, key, { configurable: true, ...descriptor });
	restores.push(() => {
		if (original == null) Reflect.deleteProperty(target, key);
		else Object.defineProperty(target, key, original);
	});
}

async function settle() {
	for (let i = 0; i < 3; i++) {
		await vi.advanceTimersByTimeAsync(0);
		await nextTick();
		for (const cb of rafCallbacks.splice(0)) cb(0);
	}
}

const rowHeight = (el: HTMLElement) => Number.parseFloat(el.style.height) || ROW;

function mountTimeline() {
	const view = render(defineComponent({
		setup: () => () => h('div', { 'data-testid': 'scroll', style: { overflowY: 'auto' } }, [h(MkStreamingNotesTimeline, { src: 'home' })]),
	}), {
		global: {
			stubs: { MkLoading: { template: '<div />' }, MkAd: { template: '<div />' } },
			directives: { appear: {} },
		},
	});
	const scrollEl = view.container.querySelector<HTMLElement>('[data-testid="scroll"]')!;
	const list = () => scrollEl.querySelector<HTMLElement>('[style*="padding-bottom"]')!;
	const rows = () => [...list().children] as HTMLElement[];

	const loadMore = async () => {
		[...scrollEl.querySelectorAll<HTMLButtonElement>('button[class*="more"]')].at(-1)!.click();
		await settle();
	};

	const timeline = {
		scrollEl,
		loadMore,
		noteIds: () => [...scrollEl.querySelectorAll('[data-testid="note"]')].map(el => el.textContent),
		totalHeight: () => Number.parseFloat(list().style.paddingTop || '0')
			+ rows().reduce((sum, el) => sum + rowHeight(el), 0)
			+ Number.parseFloat(list().style.paddingBottom || '0'),
		/** ビューポート上端にあるノートのID (仮行なら undefined) */
		noteAtTop: () => {
			let bottom = Number.parseFloat(list().style.paddingTop || '0');
			for (const el of rows()) {
				bottom += rowHeight(el);
				if (bottom > scrollEl.scrollTop) {
					const note = el.matches('[data-testid="note"]') ? el : el.querySelector('[data-testid="note"]');
					return note?.textContent;
				}
			}
			return undefined;
		},
		scrollTo: async (top: number) => {
			scrollEl.scrollTop = top;
			scrollEl.dispatchEvent(new Event('scroll'));
			scrollEl.dispatchEvent(new Event('scrollend'));
			await settle();
		},
		/** 末尾まで下へスクロールし、途中の行を実測させる */
		sweep: async () => {
			// 実測で全体の高さが伸びるので、末尾が変わらなくなるまで進む。不具合で進めない場合に備えて回数を制限する
			for (let i = 0; scrollEl.scrollTop < timeline.totalHeight() - VIEWPORT; i++) {
				if (i >= 500) throw new Error('sweep did not reach the bottom');
				await timeline.scrollTo(Math.min(scrollEl.scrollTop + 600, timeline.totalHeight() - VIEWPORT));
			}
		},
		/** 過去のページを count 回読み込み、最後のページまで実測させる */
		loadOlder: async (count: number) => {
			for (let i = 0; i < count; i++) {
				await timeline.sweep();
				await loadMore();
			}
			await timeline.sweep();
		},
	};
	return timeline;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	preferState.animation = false;
	preferState.enablePullToRefresh = false;
	preferState.enableInfiniteScroll = true;
	preferState['experimental.enableTimelineVirtualScroll'] = true;
	mocks.store.s.realtimeMode = true;
	posted = [];
	mocks.misskeyApi.mockReset();
	mocks.misskeyApi.mockImplementation(fakeApi);

	rafCallbacks = [];
	override(window, 'requestAnimationFrame', { writable: true, value: (cb: FrameRequestCallback) => rafCallbacks.push(cb) });
	override(window, 'cancelAnimationFrame', { writable: true, value: () => {} });
	override(window, 'ResizeObserver', { writable: true, value: class { observe() {} unobserve() {} disconnect() {} } });
	override(HTMLElement.prototype, 'clientHeight', { get: () => VIEWPORT });
	override(HTMLElement.prototype, 'getClientRects', { writable: true, value: () => [{}] });
	override(HTMLElement.prototype, 'scrollBy', {
		writable: true,
		value: function(this: HTMLElement, options: ScrollToOptions) { this.scrollTop += options.top ?? 0; },
	});
	override(HTMLElement.prototype, 'getBoundingClientRect', {
		writable: true,
		value: function(this: HTMLElement) {
			const scrollEl = this.ownerDocument.querySelector<HTMLElement>('[data-testid="scroll"]');
			// 仮行だけが描画されていてもリストと分かるように padding で判定する
			const top = this.style.paddingBottom !== '' ? -(scrollEl?.scrollTop ?? 0) : 0;
			const height = this.hasAttribute('data-virtual-id') ? rowHeight(this) : VIEWPORT;
			return { x: 0, y: top, top, left: 0, right: 0, bottom: top + height, width: 0, height, toJSON: () => ({}) } as DOMRect;
		},
	});
});

afterEach(() => {
	cleanup();
	for (const key of PREF_KEYS) {
		if (originalState[key] === undefined) delete preferState[key];
		else preferState[key] = originalState[key];
	}
	for (const restore of restores.splice(0).reverse()) restore();
	vi.useRealTimers();
});

describe('MkStreamingNotesTimeline history window', () => {
	// 初回15件 + 30件 x 13 = 405件
	const LOADED = 405;

	async function mountLongTimeline() {
		const timeline = mountTimeline();
		await settle();
		await timeline.loadOlder(13);
		return timeline;
	}

	test('keeps the total height and the note being read when the window detaches newer notes', async () => {
		const timeline = mountTimeline();
		await settle();
		await timeline.loadOlder(9); // 285件
		expect(timeline.totalHeight()).toBe(285 * ROW);

		// 末尾で手動の読み込みをして315件になり、初めて新しい側が切り離される
		const top = timeline.scrollEl.scrollTop;
		const id = timeline.noteAtTop();
		expect(id).toBe(DB[top / ROW].id);
		await timeline.loadMore();
		expect(timeline.scrollEl.scrollTop).toBe(top);
		expect(timeline.noteAtTop()).toBe(id);
		// 追加した30件は未計測 (推定150px) を含むので下限で確認する
		expect(timeline.totalHeight()).toBeGreaterThanOrEqual(285 * ROW + 30 * 150);

		await timeline.loadOlder(3);
		expect(timeline.totalHeight()).toBe(LOADED * ROW);
	});

	test('restores adjacent history without moving the scroll position', async () => {
		const timeline = await mountLongTimeline();
		mocks.misskeyApi.mockClear();

		// 切り離し境界 (405 - 300 = 105件目) の少し下から上へ戻る
		for (let index = 180; index >= 110; index -= 3) await timeline.scrollTo(index * ROW);

		expect(mocks.misskeyApi.mock.calls.some(call => call[1].sinceId != null)).toBe(true);
		expect(timeline.scrollEl.scrollTop).toBe(111 * ROW);
		expect(timeline.noteAtTop()).toBe(DB[111].id);
		expect(timeline.totalHeight()).toBe(LOADED * ROW);
	});

	test('fetches the page at a distant position directly after the scrollbar stops', async () => {
		const timeline = await mountLongTimeline();
		mocks.misskeyApi.mockClear();

		await timeline.scrollTo(20 * ROW);
		await vi.advanceTimersByTimeAsync(1000);
		await settle();

		expect(timeline.noteAtTop()).toBe(DB[20].id);
		expect(timeline.scrollEl.scrollTop).toBe(20 * ROW);
		expect(timeline.totalHeight()).toBe(LOADED * ROW);
		// 境界付近から隣接ページを順に辿らず、最初の取得で移動先のページを指定する (後続は前後の先読み)
		const queries = mocks.misskeyApi.mock.calls.map(call => call[1] as Query);
		expect(queries[0].untilId! > DB[20].id).toBe(true);
		expect(queries.length).toBeLessThanOrEqual(3);
	});

	for (const [name, index, latest] of [['the boundary where it failed', 105, true], ['another part of the history', 20, false]] as const) {
		test(`retries after a failed return to the top from ${name}`, async () => {
			override(HTMLElement.prototype, 'scroll', {
				writable: true,
				value: function(this: HTMLElement, options: ScrollToOptions) { this.scrollTop = options.top ?? 0; },
			});
			const timeline = await mountLongTimeline();
			mocks.misskeyApi.mockImplementationOnce(async () => { throw new Error('failed'); });
			timeline.scrollEl.scrollTop = 0;
			globalEvents.emit('scrollToTop', timeline.scrollEl);
			await settle();

			// 405件目まで読んだので、新しい側は105件が仮行
			await timeline.scrollTo(index * ROW - ROW);
			await vi.advanceTimersByTimeAsync(1000);
			await settle();
			mocks.misskeyApi.mockClear();
			timeline.scrollEl.querySelectorAll<HTMLButtonElement>('button[class*="historyButton"]')[0].click();
			await settle();

			const first = mocks.misskeyApi.mock.calls[0][1] as Query;
			expect(first.sinceId == null && first.untilId == null).toBe(latest);
			expect(timeline.scrollEl.scrollTop).toBe(latest ? 0 : index * ROW - ROW);
			if (latest) expect(timeline.noteAtTop()).toBe(DB[0].id);
		});
	}

	test('holds the timeline height only while the vertical scrollbar is grabbed', async () => {
		override(HTMLElement.prototype, 'offsetWidth', { get: () => 600 });
		override(HTMLElement.prototype, 'clientWidth', { get: () => 585 });
		const timeline = mountTimeline();
		await settle();
		const { scrollEl } = timeline;
		override(scrollEl, 'getBoundingClientRect', { value: () => ({ left: 0, right: 600, top: 0 }) });
		const root = scrollEl.querySelector<HTMLElement>('[style*="padding-bottom"]')!.parentElement!;
		const down = (target: HTMLElement, init: PointerEventInit) => target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientY: 100, pointerType: 'mouse', ...init }));

		down(scrollEl, { clientX: 300 }); // 本文側
		down(scrollEl, { clientX: 590, button: 2 });
		down(scrollEl, { clientX: 590, pointerType: 'touch' });
		down(root, { clientX: 590 });
		expect(root.style.height).toBe('');

		for (const release of ['pointerup', 'mouseup', 'pointercancel', 'blur']) {
			down(scrollEl, { clientX: 590 });
			expect(root.style.height).toBe(`${VIEWPORT}px`);
			expect(root.style.overflow).toBe('clip');
			window.dispatchEvent(new Event(release));
			expect(root.style.height).toBe('');
			expect(root.style.overflow).toBe('');
		}

		// 掴んでいる間は取得せず、離したときに着地点を取得する。scrollend が欠けても取得できる
		await timeline.loadOlder(13);
		mocks.misskeyApi.mockClear();
		down(scrollEl, { clientX: 590 });
		scrollEl.scrollTop = 20 * ROW;
		scrollEl.dispatchEvent(new Event('scroll'));
		await vi.advanceTimersByTimeAsync(1000);
		await settle();
		expect(mocks.misskeyApi).not.toHaveBeenCalled();
		window.dispatchEvent(new Event('pointerup'));
		await vi.advanceTimersByTimeAsync(1000);
		await settle();
		expect(timeline.noteAtTop()).toBe(DB[20].id);
		// 着地点の取得は1回だけ (後続は前後の先読み)
		const queries = mocks.misskeyApi.mock.calls.map(call => call[1] as Query);
		expect(queries.filter(q => q.untilId != null && q.untilId > DB[20].id && q.untilId <= DB[0].id)).toHaveLength(1);

		down(scrollEl, { clientX: 590 });
		cleanup();
		expect(root.style.height).toBe('');
	});

	test('does not detach any notes while virtual scroll is disabled', async () => {
		preferState['experimental.enableTimelineVirtualScroll'] = false;
		const timeline = mountTimeline();
		await settle();
		for (let i = 0; i < 13; i++) {
			[...timeline.scrollEl.querySelectorAll<HTMLButtonElement>('button[class*="more"]')].at(-1)!.click();
			await settle();
		}
		expect(timeline.noteIds()).toEqual(DB.slice(0, LOADED).map(n => n.id));
	});
});

describe('MkStreamingNotesTimeline new notes after returning to the top', () => {
	const NEW_NOTES = [601, 602, 603, 604].map(n => ({
		id: `n${String(n).padStart(4, '0')}`,
		createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
		userId: 'u',
	}));
	// 新しい順。新着4件の後ろに初回15件 + 30件を読み込むので、49件が既読
	const ALL = [...NEW_NOTES.toReversed(), ...DB];
	const READ = 49;

	async function receiveAtTopAfterOnePage() {
		const timeline = mountTimeline();
		await settle();
		await timeline.loadOlder(1);
		await timeline.scrollTo(0);
		mocks.misskeyApi.mockClear();

		for (const note of NEW_NOTES) {
			mocks.emitNote!({ ...note });
			await settle();
			await vi.advanceTimersByTimeAsync(1000);
			await settle();
		}
		return timeline;
	}

	test('does not refetch older notes while staying at the top', async () => {
		const timeline = await receiveAtTopAfterOnePage();

		expect(timeline.scrollEl.scrollTop).toBe(0);
		expect(timeline.noteAtTop()).toBe(ALL[0].id);
		expect(mocks.misskeyApi.mock.calls.map(call => call[1])).toEqual([]);
		expect(timeline.totalHeight()).toBe(READ * ROW);
	});

	test('loads older notes as needed when scrolling back after receiving new notes', async () => {
		const timeline = await receiveAtTopAfterOnePage();

		for (let index = 5; index <= READ - VIEWPORT / ROW; index += 5) {
			await timeline.scrollTo(index * ROW);
			await vi.advanceTimersByTimeAsync(1000);
			await settle();
			expect(timeline.noteAtTop()).toBe(ALL[index].id);
		}
		expect(timeline.noteIds()).toContain(ALL[READ - 1].id);
		expect(timeline.totalHeight()).toBeGreaterThanOrEqual(READ * ROW);

		// 既読の末尾より先も続けて読める
		await timeline.loadOlder(1);
		await timeline.scrollTo(READ * ROW);
		expect(timeline.noteAtTop()).toBe(ALL[READ].id);
	});

	test('waits for the manual button on placeholders when infinite scroll is disabled', async () => {
		preferState.enableInfiniteScroll = false;
		const timeline = await receiveAtTopAfterOnePage();
		const button = () => timeline.scrollEl.querySelector<HTMLButtonElement>('button[class*="historyButton"]');
		expect(mocks.misskeyApi).not.toHaveBeenCalled();

		// 30件目以降が仮行
		await timeline.scrollTo(34 * ROW);
		await vi.advanceTimersByTimeAsync(1000);
		await settle();
		expect(mocks.misskeyApi).not.toHaveBeenCalled();
		expect(timeline.noteAtTop()).toBeUndefined();
		expect(button()).not.toBeNull();

		button()!.click();
		await settle();
		expect(mocks.misskeyApi).toHaveBeenCalledTimes(1);
		expect(timeline.noteAtTop()).toBe(ALL[34].id);
		expect(timeline.scrollEl.scrollTop).toBe(34 * ROW);
		expect(timeline.totalHeight()).toBeGreaterThanOrEqual(READ * ROW);
	});
});

describe('MkStreamingNotesTimeline queued notes when newer history reconnects', () => {
	const makeNew = (n: number) => ({
		id: `n${String(n).padStart(4, '0')}`,
		createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
		userId: 'u',
	});

	/** 古い履歴を読んでいる間に新着が3件届いた状態にする */
	async function queueWhileReading(receive: (n: number) => Promise<void>) {
		const timeline = mountTimeline();
		await settle();
		await timeline.loadOlder(13);
		for (const n of [601, 602, 603]) await receive(n);
		expect(timeline.scrollEl.querySelector('button[class*="newButton"]')).not.toBeNull();
		return timeline;
	}

	const stream = async (n: number) => {
		mocks.emitNote!(makeNew(n));
		await settle();
	};
	// 投稿直後のポーリングと同じ経路
	const poll = async (n: number) => {
		posted.unshift(makeNew(n));
		globalEvents.emit('notePosted', makeNew(n) as never);
		await settle();
	};

	async function jump(timeline: ReturnType<typeof mountTimeline>, index: number) {
		await timeline.scrollTo(index * ROW);
		await vi.advanceTimersByTimeAsync(1000);
		await settle();
	}

	for (const [name, receive, realtimeMode] of [['stream', stream, true], ['polling', poll, false]] as const) {
		test(`releases the queue before the next ${name} note after dragging to the top`, async () => {
			mocks.store.s.realtimeMode = realtimeMode;
			const timeline = await queueWhileReading(receive);

			await jump(timeline, 0);
			expect(timeline.scrollEl.querySelector('button[class*="newButton"]')).toBeNull();
			await receive(604);

			expect(timeline.scrollEl.scrollTop).toBe(0);
			expect(timeline.noteIds().slice(0, 6)).toEqual(['n0604', 'n0603', 'n0602', 'n0601', 'n0600', 'n0599']);
		});
	}

	// 20件目への移動は先頭まで繋がらず、5件目への移動は先頭まで繋がるが位置は先頭ではない
	for (const index of [20, 5]) {
		test(`keeps the queue while staying at note ${index} instead of the top`, async () => {
			const timeline = await queueWhileReading(stream);

			await jump(timeline, index);

			expect(timeline.noteAtTop()).toBe(DB[index].id);
			expect(timeline.scrollEl.scrollTop).toBe(index * ROW);
			expect(timeline.scrollEl.querySelector('button[class*="newButton"]')).not.toBeNull();
		});
	}
});
