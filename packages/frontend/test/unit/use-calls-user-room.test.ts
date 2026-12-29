/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { effectScope } from 'vue';
import type { ComputedRef } from 'vue';

const fixture = vi.hoisted(() => ({
	api: vi.fn(),
	channelHandlers: new Map<string, (event: unknown) => void>(),
	streamHandlers: new Map<string, () => void>(),
	useChannel: vi.fn(),
}));

vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: fixture.api }));
vi.mock('@/stream.js', () => ({
	useStream: () => ({
		useChannel: fixture.useChannel,
		on: (type: string, handler: () => void) => fixture.streamHandlers.set(type, handler),
		off: vi.fn(),
	}),
}));

type UseCallsUserRoom = typeof import('@/composables/use-calls-user-room.js')['useCallsUserRoom'];

let useCallsUserRoom: UseCallsUserRoom;
let activeRooms: Map<string, string>;
let scopes: Array<ReturnType<typeof effectScope>>;

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function mount(userId: string): ComputedRef<string | null> {
	const scope = effectScope();
	scopes.push(scope);
	return scope.run(() => useCallsUserRoom(userId))!;
}

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		await vi.advanceTimersByTimeAsync(1);
		await Promise.resolve();
	}
}

beforeEach(async () => {
	vi.resetModules();
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));
	scopes = [];
	activeRooms = new Map();
	fixture.api.mockReset();
	fixture.channelHandlers.clear();
	fixture.streamHandlers.clear();
	fixture.useChannel.mockReset();
	fixture.useChannel.mockImplementation(() => ({
		on: (type: string, handler: (event: unknown) => void) => fixture.channelHandlers.set(type, handler),
		send: vi.fn(),
		dispose: vi.fn(),
	}));
	fixture.api.mockImplementation(async (_endpoint: string, params: { userIds: string[] }) =>
		params.userIds.flatMap(userId => {
			const roomId = activeRooms.get(userId);
			return roomId == null ? [] : [{ userId, roomId }];
		}));
	({ useCallsUserRoom } = await import('@/composables/use-calls-user-room.js'));
});

afterEach(() => {
	for (const scope of scopes) scope.stop();
	vi.useRealTimers();
});

describe('useCallsUserRoom caching', () => {
	test('caches hidden users including no-call state and reuses them on remount', async () => {
		activeRooms.set('user-a', 'room-a');
		const first = mount('user-a');
		await settle();
		expect(first.value).toBe('room-a');
		expect(fixture.api).toHaveBeenCalledTimes(1);

		scopes[0].stop();
		const remounted = mount('user-a');
		await settle();
		expect(remounted.value).toBe('room-a');
		expect(fixture.api).toHaveBeenCalledTimes(1);

		const noCall = mount('user-b');
		await settle();
		expect(noCall.value).toBeNull();
		expect(fixture.api).toHaveBeenCalledTimes(2);
		scopes[2].stop();
		const noCallRemounted = mount('user-b');
		await settle();
		expect(noCallRemounted.value).toBeNull();
		expect(fixture.api).toHaveBeenCalledTimes(2);
	});

	test('shares one request for duplicate observers and retains the cache until the last one unmounts', async () => {
		activeRooms.set('user-a', 'room-a');
		const a = mount('user-a');
		const b = mount('user-a');
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(1);
		expect(a.value).toBe('room-a');
		expect(b.value).toBe('room-a');

		scopes[0].stop();
		scopes[1].stop();
		const remounted = mount('user-a');
		await settle();
		expect(remounted.value).toBe('room-a');
		expect(fixture.api).toHaveBeenCalledTimes(1);
	});

	test('expires hidden entries after the TTL', async () => {
		activeRooms.set('user-a', 'room-a');
		const first = mount('user-a');
		await settle();
		scopes[0].stop();

		await vi.advanceTimersByTimeAsync(30_001);
		activeRooms.delete('user-a');
		const remounted = mount('user-a');
		await settle();
		expect(remounted.value).toBeNull();
		expect(fixture.api).toHaveBeenCalledTimes(2);
	});

	test('uses fetch time as the TTL basis across repeated hide and show', async () => {
		activeRooms.set('user-a', 'room-a');
		const first = mount('user-a');
		await settle();
		scopes[0].stop();

		await vi.advanceTimersByTimeAsync(10_000);
		const remounted = mount('user-a');
		await settle();
		expect(remounted.value).toBe('room-a');
		expect(fixture.api).toHaveBeenCalledTimes(1);
		scopes[1].stop();

		await vi.advanceTimersByTimeAsync(20_001);
		activeRooms.delete('user-a');
		const expired = mount('user-a');
		await settle();
		expect(expired.value).toBeNull();
		expect(fixture.api).toHaveBeenCalledTimes(2);
	});

	test('does not cache a user that stayed displayed past the TTL', async () => {
		activeRooms.set('user-a', 'room-a');
		const first = mount('user-a');
		await settle();
		await vi.advanceTimersByTimeAsync(30_001);
		scopes[0].stop();

		activeRooms.delete('user-a');
		const remounted = mount('user-a');
		await settle();
		expect(remounted.value).toBeNull();
		expect(fixture.api).toHaveBeenCalledTimes(2);
	});

	test('evicts the oldest hidden entries when the hidden cache exceeds its limit', async () => {
		const userIds = Array.from({ length: 205 }, (_, i) => `user-${i}`);
		for (const userId of userIds) activeRooms.set(userId, `room-${userId}`);
		const mounted = userIds.map(userId => ({ userId, room: mount(userId) }));
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(3);
		for (const { userId, room } of mounted) expect(room.value).toBe(`room-${userId}`);
		for (const scope of scopes) scope.stop();
		scopes = [];

		const evicted = mount('user-0');
		await settle();
		expect(evicted.value).toBe('room-user-0');
		expect(fixture.api).toHaveBeenCalledTimes(4);

		const cached = mount('user-204');
		await settle();
		expect(cached.value).toBe('room-user-204');
		expect(fixture.api).toHaveBeenCalledTimes(4);
	});

	test('deduplicates in-flight requests across unmount and remount', async () => {
		activeRooms.set('user-a', 'room-a');
		const pending = deferred<Array<{ userId: string; roomId: string }>>();
		fixture.api.mockReturnValueOnce(pending.promise);
		const first = mount('user-a');
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(1);
		scopes[0].stop();

		const remounted = mount('user-a');
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(1);
		expect(remounted.value).toBeNull();

		pending.resolve([{ userId: 'user-a', roomId: 'room-a' }]);
		await settle();
		expect(remounted.value).toBe('room-a');
		expect(fixture.api).toHaveBeenCalledTimes(1);
	});

	test('refetches in a new generation while an old request is in flight and keeps the new in-flight state', async () => {
		const oldPending = deferred<Array<{ userId: string; roomId: string }>>();
		const newPending = deferred<Array<{ userId: string; roomId: string }>>();
		fixture.api.mockReturnValueOnce(oldPending.promise).mockReturnValueOnce(newPending.promise);
		const first = mount('user-a');
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(1);

		fixture.channelHandlers.get('updated')?.({ action: 'ended', room: { id: 'room-old' } });
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(2);
		expect(fixture.api.mock.calls[1][1]).toEqual({ userIds: ['user-a'] });

		oldPending.resolve([{ userId: 'user-a', roomId: 'room-old' }]);
		await settle();
		expect(first.value).toBeNull();

		scopes[0].stop();
		const remounted = mount('user-a');
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(2);

		newPending.resolve([{ userId: 'user-a', roomId: 'room-new' }]);
		await settle();
		expect(remounted.value).toBe('room-new');
		expect(fixture.api).toHaveBeenCalledTimes(2);
	});

	test('keeps the new value when an old-generation response resolves after the new one', async () => {
		const oldPending = deferred<Array<{ userId: string; roomId: string }>>();
		fixture.api.mockReturnValueOnce(oldPending.promise);
		const room = mount('user-a');
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(1);

		activeRooms.set('user-a', 'room-new');
		fixture.channelHandlers.get('updated')?.({ action: 'ended', room: { id: 'room-old' } });
		await settle();
		expect(room.value).toBe('room-new');
		expect(fixture.api).toHaveBeenCalledTimes(2);

		oldPending.resolve([{ userId: 'user-a', roomId: 'room-old' }]);
		await settle();
		expect(room.value).toBe('room-new');
		expect(fixture.api).toHaveBeenCalledTimes(2);
	});

	test('does not cache failures and retries after remount', async () => {
		fixture.api.mockRejectedValueOnce(new Error('network'));
		const first = mount('user-a');
		await settle();
		expect(first.value).toBeNull();
		expect(fixture.api).toHaveBeenCalledTimes(1);
		scopes[0].stop();

		activeRooms.set('user-a', 'room-a');
		const remounted = mount('user-a');
		await settle();
		expect(remounted.value).toBe('room-a');
		expect(fixture.api).toHaveBeenCalledTimes(2);
	});

	test('invalidates observed and hidden cache entries on room stream events and refetches observed users', async () => {
		activeRooms.set('user-a', 'room-a');
		activeRooms.set('user-b', 'room-b');
		const observed = mount('user-a');
		const hidden = mount('user-b');
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(1);
		scopes[1].stop();

		activeRooms.delete('user-a');
		fixture.channelHandlers.get('updated')?.({ action: 'ended', room: { id: 'room-a' } });
		await settle();
		expect(observed.value).toBeNull();
		expect(fixture.api).toHaveBeenCalledTimes(2);
		expect(fixture.api.mock.calls[1][1]).toEqual({ userIds: ['user-a'] });

		activeRooms.set('user-b', 'room-b2');
		const hiddenRemounted = mount('user-b');
		await settle();
		expect(hiddenRemounted.value).toBe('room-b2');
		expect(fixture.api).toHaveBeenCalledTimes(3);
	});

	test('refreshes on reconnect but not on the initial connect event', async () => {
		activeRooms.set('user-a', 'room-a');
		const room = mount('user-a');
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(1);

		fixture.streamHandlers.get('_connected_')?.();
		await settle();
		expect(fixture.api).toHaveBeenCalledTimes(1);

		activeRooms.set('user-a', 'room-a2');
		fixture.streamHandlers.get('_disconnected_')?.();
		fixture.streamHandlers.get('_connected_')?.();
		await settle();
		expect(room.value).toBe('room-a2');
		expect(fixture.api).toHaveBeenCalledTimes(2);
	});
});
