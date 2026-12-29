/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, expect, test, vi } from 'vitest';
import { effectScope } from 'vue';
import * as Misskey from 'misskey-js';
import { useNoteCapture } from '@/composables/use-note-capture.js';

const connection = vi.hoisted(() => ({ send: vi.fn(), on: vi.fn(), off: vi.fn() }));

vi.mock('@/stream.js', () => ({ useStream: () => connection }));
vi.mock('@/i.js', () => ({ $i: { id: 'me' } }));
vi.mock('@/store.js', () => ({ store: { s: { realtimeMode: true } } }));

const sent = () => connection.send.mock.calls.map(([type]) => type);

function capture(createdAt: Date) {
	const scope = effectScope(true);
	const note = { id: 'a', createdAt: createdAt.toISOString(), reactions: {}, reactionCount: 0, reactionEmojis: {} } as Misskey.entities.Note;
	return { scope, ...scope.run(() => useNoteCapture({ note, parentNote: null }))! };
}

beforeEach(() => {
	vi.clearAllMocks();
});

test('購読の更新では、サーバー側の参照数が増えないよう解除してから購読し直す', () => {
	const { scope, renew } = capture(new Date());
	expect(sent()).toEqual(['sr']);

	renew();
	expect(sent()).toEqual(['sr', 'un', 'sr']);

	scope.stop();
	expect(sent()).toEqual(['sr', 'un', 'sr', 'un']);
	expect(connection.on).toHaveBeenCalledTimes(2);
	expect(connection.off).toHaveBeenCalledTimes(2);

	renew();
	expect(connection.send).toHaveBeenCalledTimes(4);
});

test('古いノートは操作するまで購読せず、操作後の購読も破棄時に解除する', () => {
	const { scope, subscribe, renew } = capture(new Date(0));
	renew();
	expect(sent()).toEqual([]);

	subscribe();
	expect(sent()).toEqual(['sr']);

	scope.stop();
	expect(sent()).toEqual(['sr', 'un']);
});
