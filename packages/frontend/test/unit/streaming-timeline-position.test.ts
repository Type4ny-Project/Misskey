/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue';
import { preferState } from '../setup.unit.js';
import MkStreamingNotesTimeline from '@/components/MkStreamingNotesTimeline.vue';

const mocks = vi.hoisted(() => {
	const noteHandlers = new Map<string, (note: unknown) => void>();
	return {
		noteHandlers,
		misskeyApi: vi.fn(),
		useStream: () => ({
			useChannel(name: string) {
				return {
					on(event: string, cb: (note: unknown) => void) {
						if (name === 'homeTimeline' && event === 'note') noteHandlers.set('note', cb);
					},
					dispose: vi.fn(),
				};
			},
		}),
	};
});

vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: mocks.misskeyApi }));
vi.mock('@/stream.js', () => ({ useStream: mocks.useStream }));
vi.mock('@/store.js', () => ({ store: { s: { realtimeMode: true } } }));
vi.mock('@/utility/sound.js', () => ({ playMisskeySfx: vi.fn(), playMisskeySfxFile: vi.fn(), isAudioContextInitialized: () => false, isMute: () => false }));
vi.mock('@/components/MkNote.vue', () => ({ default: { props: ['note'], template: '<div data-testid="note">{{ note.id }}</div>' } }));

const PREF_KEYS = ['animation', 'experimental.enableTimelineVirtualScroll', 'enablePullToRefresh'];
const originalState = Object.fromEntries(PREF_KEYS.map(key => [key, preferState[key]]));

function makeNote(id: number) {
	return {
		id: `n${String(id).padStart(4, '0')}`,
		createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString(),
		userId: 'u',
	};
}

function emitNote(id: number) {
	mocks.noteHandlers.get('note')?.(makeNote(id));
}

const flushPromises = async () => {
	await Promise.resolve();
	await nextTick();
};

function mountTimeline(initialTop: number) {
	const show = ref(true);
	const Content = defineComponent({
		setup: () => () => h('div', {
			'data-testid': 'scroll',
			style: { overflowY: 'auto', height: '800px' },
		}, [h(MkStreamingNotesTimeline, { src: 'home' })]),
	});
	const Root = defineComponent({
		setup: () => () => h(KeepAlive, null, {
			default: () => show.value ? h(Content) : h('div', { 'data-testid': 'other' }),
		}),
	});
	const view = render(Root, {
		global: {
			stubs: { MkLoading: { template: '<div />' }, MkAd: { template: '<div />' } },
			directives: { appear: {} },
		},
	});
	const scrollEl = view.container.querySelector<HTMLElement>('[data-testid="scroll"]')!;
	scrollEl.scrollTop = initialTop;

	return {
		view,
		scrollEl,
		noteIds: () => [...view.container.querySelectorAll<HTMLElement>('[data-testid="note"]')].map(el => el.textContent),
		queuedButton: () => view.container.querySelector<HTMLButtonElement>('[class*="newButton"]'),
		scroll: () => scrollEl.dispatchEvent(new Event('scroll')),
		setShown: (shown: boolean) => {
			show.value = shown;
			return nextTick();
		},
	};
}

beforeEach(() => {
	preferState.animation = false;
	preferState['experimental.enableTimelineVirtualScroll'] = false;
	mocks.noteHandlers.clear();
	mocks.misskeyApi.mockReset();
	mocks.misskeyApi.mockImplementation(async (endpoint: string) => endpoint === 'notes/timeline'
		? Array.from({ length: 165 }, (_, i) => makeNote(165 - i))
		: []);
});

afterEach(() => {
	cleanup();
	for (const key of PREF_KEYS) {
		if (originalState[key] === undefined) delete preferState[key];
		else preferState[key] = originalState[key];
	}
	vi.restoreAllMocks();
});

describe('MkStreamingNotesTimeline KeepAlive scroll position', () => {
	test('keeps the list and queues notes while detached, then releases them on explicit top move', async () => {
		const timeline = mountTimeline(500);
		await flushPromises();
		expect(timeline.noteIds()).toHaveLength(165);

		timeline.scroll();
		await nextTick();
		await timeline.setShown(false);
		expect(timeline.scrollEl.isConnected).toBe(false);

		// 切り離されたDOMの0と遅延スクロールで先頭扱いにならない
		timeline.scrollEl.scrollTop = 0;
		emitNote(200);
		emitNote(201);
		timeline.scroll();
		await nextTick();

		await timeline.setShown(true);
		expect(timeline.noteIds()).toHaveLength(165);
		expect(timeline.queuedButton()).not.toBeNull();

		// 明示的に先頭へ移動してキューを取り出す
		timeline.scrollEl.scrollTop = 0;
		timeline.scroll();
		await nextTick();
		expect(timeline.noteIds()[0]).toBe('n0201');
		expect(timeline.queuedButton()).toBeNull();
	});

	test('reflects new notes while detached when the timeline was at the top', async () => {
		const timeline = mountTimeline(0);
		await flushPromises();
		timeline.scroll();
		await nextTick();

		await timeline.setShown(false);
		emitNote(200);
		await nextTick();
		await timeline.setShown(true);
		expect(timeline.noteIds()[0]).toBe('n0200');
		expect(timeline.queuedButton()).toBeNull();
	});

	test('syncs pull-to-refresh scroll lock with scroll position and unlocks on unmount', async () => {
		preferState.enablePullToRefresh = true;
		const timeline = mountTimeline(0);
		await flushPromises();
		const scroll = timeline.scrollEl;
		expect(scroll.style.touchAction).toBe('pan-x pan-down pinch-zoom');
		expect(scroll.style.overscrollBehavior).toBe('auto none');

		scroll.scrollTop = 500;
		timeline.scroll();
		await nextTick();
		expect(scroll.style.touchAction).toBe('auto');
		expect(scroll.style.overscrollBehavior).toBe('auto contain');

		scroll.scrollTop = 0;
		timeline.scroll();
		await nextTick();
		expect(scroll.style.touchAction).toBe('pan-x pan-down pinch-zoom');

		timeline.view.unmount();
		expect(scroll.style.touchAction).toBe('auto');
		expect(scroll.style.overscrollBehavior).toBe('auto contain');
	});
});
