/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { defineComponent, h, nextTick, onScopeDispose, provide, ref } from 'vue';
import * as Misskey from 'misskey-js';
import { useNote } from '@/composables/use-note.js';
import { noteEvents } from '@/composables/use-note-capture.js';
import { DI } from '@/di.js';
import { NoteStateStore } from '@/utility/note-state-store.js';

function createNote(id: string): Misskey.entities.Note {
	return {
		id,
		createdAt: '2020-01-01T00:00:00.000Z',
		text: 'hello',
		cw: 'cw',
		userId: 'user',
		user: { id: 'user', username: 'user', host: null, name: null },
		visibility: 'public',
		reactions: { '👍': 1 },
		reactionCount: 1,
		reactionEmojis: {},
		fileIds: [],
		files: [],
		renoteId: null,
		replyId: null,
	} as unknown as Misskey.entities.Note;
}

function renderList(store: NoteStateStore | null, note: Misskey.entities.Note) {
	const visible = ref(true);
	let state!: ReturnType<typeof useNote>;

	const Row = defineComponent({
		props: { note: { type: Object, required: true } },
		setup(props) {
			state = useNote({ note: props.note as Misskey.entities.Note });
			return () => h('div', JSON.stringify(state.$appearNote.reactions));
		},
	});

	render(defineComponent({
		setup() {
			provide(DI.noteStateStore, store);
			return () => visible.value ? h(Row, { note }) : null;
		},
	}));

	return {
		getState: () => state,
		setVisible: async (value: boolean) => {
			visible.value = value;
			await nextTick();
		},
	};
}

afterEach(() => {
	cleanup();
});

describe('NoteStateStore', () => {
	test('描画範囲外にある間のリアクションの増減を反映し続ける', async () => {
		const store = new NoteStateStore();
		const list = renderList(store, createNote('a'));

		noteEvents.emit('reacted:a', { userId: 'u1', reaction: '👍' });
		await list.setVisible(false);
		noteEvents.emit('reacted:a', { userId: 'u2', reaction: '👍' });
		noteEvents.emit('reacted:a', { userId: 'u2', reaction: '🎉' });
		noteEvents.emit('unreacted:a', { userId: 'u1', reaction: '👍' });
		await list.setVisible(true);

		expect(list.getState().$appearNote.reactions).toEqual({ '👍': 2, '🎉': 1 });
		expect(list.getState().$appearNote.reactionCount).toBe(3);

		// 描画し直しても二重に数えない
		noteEvents.emit('reacted:a', { userId: 'u3', reaction: '🎉' });
		expect(list.getState().$appearNote.reactions).toEqual({ '👍': 2, '🎉': 2 });
	});

	test('CWの開閉状態を描画し直した後も維持する', async () => {
		const list = renderList(new NoteStateStore(), createNote('b'));
		list.getState().showContent.value = true;
		await list.setVisible(false);
		await list.setVisible(true);
		expect(list.getState().showContent.value).toBe(true);
	});

	test('保持先がなければコンポーネントの破棄時に購読を解除する', async () => {
		const list = renderList(null, createNote('c'));
		expect(noteEvents.listenerCount('reacted:c')).toBe(1);
		await list.setVisible(false);
		expect(noteEvents.listenerCount('reacted:c')).toBe(0);
	});

	test('リストから消えたノートの購読を解除し、残りは維持する', () => {
		const store = new NoteStateStore();
		const disposed = vi.fn();
		const a = store.getOrCreate('a', () => {
			onScopeDispose(() => disposed('a'));
			return {};
		});
		store.getOrCreate('b', () => {
			onScopeDispose(() => disposed('b'));
			return {};
		});

		store.retain(new Set(['a']));
		expect(disposed.mock.calls).toEqual([['b']]);
		expect(store.getOrCreate('a', () => ({}))).toBe(a);

		store.dispose();
		expect(disposed.mock.calls).toEqual([['b'], ['a']]);
	});
});
