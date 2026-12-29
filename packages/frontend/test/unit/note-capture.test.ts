/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, expect, test, vi } from 'vitest';
import { effectScope } from 'vue';
import * as Misskey from 'misskey-js';
import { useNoteCapture } from '@/composables/use-note-capture.js';

const connection = vi.hoisted(() => {
	const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
	return {
		state: 'connected' as 'initializing' | 'reconnecting' | 'connected',
		send: vi.fn(),
		on: vi.fn((type: string, handler: (...args: unknown[]) => void) => {
			const set = handlers.get(type) ?? new Set();
			set.add(handler);
			handlers.set(type, set);
		}),
		off: vi.fn((type: string, handler: (...args: unknown[]) => void) => {
			handlers.get(type)?.delete(handler);
		}),
		emit(type: string) {
			for (const handler of handlers.get(type) ?? []) handler();
		},
		listenerCount(type: string) {
			return handlers.get(type)?.size ?? 0;
		},
		reset() {
			handlers.clear();
		},
	};
});

vi.mock('@/stream.js', () => ({ useStream: () => connection }));
vi.mock('@/i.js', () => ({ $i: { id: 'me' } }));
vi.mock('@/store.js', () => ({ store: { s: { realtimeMode: true } } }));

const sent = () => connection.send.mock.calls.map(([type]) => type);

function captureNote(note: Misskey.entities.Note) {
	const scope = effectScope(true);
	return { scope, ...scope.run(() => useNoteCapture({ note, parentNote: null }))! };
}

function capture(createdAt: Date) {
	return captureNote({ id: 'a', createdAt: createdAt.toISOString(), reactions: {}, reactionCount: 0, reactionEmojis: {} } as Misskey.entities.Note);
}

beforeEach(() => {
	vi.clearAllMocks();
	connection.state = 'connected';
	connection.reset();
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

test('接続前は購読要求を送らず、接続時に一度だけ購読する', () => {
	connection.state = 'initializing';
	const { scope } = capture(new Date());
	expect(sent()).toEqual([]);
	expect(connection.listenerCount('noteUpdated')).toBe(1);
	expect(connection.listenerCount('_connected_')).toBe(1);

	connection.state = 'connected';
	connection.emit('_connected_');
	expect(sent()).toEqual(['sr']);

	scope.stop();
	expect(sent()).toEqual(['sr', 'un']);
});

test('再接続時は接続ごとに一度だけ購読し直す', () => {
	const { scope } = capture(new Date());
	expect(sent()).toEqual(['sr']);

	connection.state = 'reconnecting';
	connection.emit('_disconnected_');
	connection.state = 'connected';
	connection.emit('_connected_');
	expect(sent()).toEqual(['sr', 'sr']);

	connection.state = 'reconnecting';
	connection.emit('_connected_');
	expect(sent()).toEqual(['sr', 'sr']);

	connection.state = 'connected';
	connection.emit('_connected_');
	expect(sent()).toEqual(['sr', 'sr', 'sr']);

	scope.stop();
	expect(sent()).toEqual(['sr', 'sr', 'sr', 'un']);
});

test('接続前に破棄された場合は、接続後も購読・解除を送らない', () => {
	connection.state = 'initializing';
	const { scope } = capture(new Date());
	expect(sent()).toEqual([]);

	scope.stop();
	expect(sent()).toEqual([]);
	expect(connection.listenerCount('noteUpdated')).toBe(0);
	expect(connection.listenerCount('_connected_')).toBe(0);

	connection.state = 'connected';
	connection.emit('_connected_');
	expect(sent()).toEqual([]);
});

test('未接続中のrenewは送信せず、再接続後の購読に任せる', () => {
	connection.state = 'reconnecting';
	const { scope, renew } = capture(new Date());
	renew();
	expect(sent()).toEqual([]);

	connection.state = 'connected';
	connection.emit('_connected_');
	expect(sent()).toEqual(['sr']);

	scope.stop();
	expect(sent()).toEqual(['sr', 'un']);
});

test('初期化時に変更可能なリアクションデータと投票データを元ノートから分離する', () => {
	const note = {
		id: 'b',
		createdAt: new Date().toISOString(),
		reactions: { '👍': 1 },
		reactionCount: 1,
		reactionEmojis: { custom: 'https://example.com/custom.png' },
		myReaction: '👍',
		myReactions: ['👍'],
		poll: { choices: [{ text: 'A', votes: 1, isVoted: false }] },
	} as unknown as Misskey.entities.Note;
	const { scope, $note } = captureNote(note);

	$note.reactionEmojis.custom = 'changed';
	$note.myReactions.push('🎉');
	$note.pollChoices[0].votes = 99;

	expect(note.reactionEmojis.custom).toBe('https://example.com/custom.png');
	expect((note as any).myReactions).toEqual(['👍']);
	expect(note.poll!.choices[0].votes).toBe(1);
	scope.stop();
});
