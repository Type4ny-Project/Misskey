/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computed, onScopeDispose, shallowReactive, toValue, watch } from 'vue';
import type { MaybeRefOrGetter } from 'vue';
import { useStream } from '@/stream.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const CACHE_TTL_MS = 30_000;
const MAX_HIDDEN_CACHE_ENTRIES = 200;

type CacheEntry = {
	roomId: string | null;
	fetchedAt: number;
};

// 表示中の値は reactive に保ち、非表示分だけ挿入順の通常 Map で保持する。
const displayedRooms = shallowReactive(new Map<string, CacheEntry>());
const hiddenRooms = new Map<string, CacheEntry>();
const observerCounts = new Map<string, number>();
const pendingUserIds = new Set<string>();
// 同一世代内だけで重複要求を抑止し、旧世代の要求は新世代を阻まない。
const inFlightUserIds = new Map<string, number>();
let flushTimer: number | null = null;
let streamStarted = false;
let streamDisconnected = false;
let cacheEpoch = 0;

// TTL は取得時刻基準。先頭から期限切れ・上限超過だけを削除する。
function pruneHidden(now: number): void {
	while (hiddenRooms.size > 0) {
		const [userId, entry] = hiddenRooms.entries().next().value!;
		if (hiddenRooms.size > MAX_HIDDEN_CACHE_ENTRIES || now - entry.fetchedAt >= CACHE_TTL_MS) {
			hiddenRooms.delete(userId);
		} else {
			break;
		}
	}
}

function putHidden(userId: string, entry: CacheEntry): void {
	hiddenRooms.delete(userId);
	hiddenRooms.set(userId, entry);
	pruneHidden(Date.now());
}

function takeHidden(userId: string): CacheEntry | null {
	const entry = hiddenRooms.get(userId);
	if (entry == null) return null;
	hiddenRooms.delete(userId);
	return Date.now() - entry.fetchedAt < CACHE_TTL_MS ? entry : null;
}

function scheduleFlush(): void {
	if (flushTimer == null && pendingUserIds.size > 0) flushTimer = window.setTimeout(() => void flush(), 0);
}

function retain(userId: string): void {
	const previous = observerCounts.get(userId) ?? 0;
	observerCounts.set(userId, previous + 1);
	if (previous > 0) return;
	startStream();
	const cached = takeHidden(userId);
	if (cached != null) {
		displayedRooms.set(userId, cached);
		return;
	}
	pendingUserIds.add(userId);
	scheduleFlush();
}

function release(userId: string): void {
	const next = (observerCounts.get(userId) ?? 1) - 1;
	if (next > 0) {
		observerCounts.set(userId, next);
		return;
	}
	observerCounts.delete(userId);
	pendingUserIds.delete(userId);
	const entry = displayedRooms.get(userId);
	displayedRooms.delete(userId);
	// 失敗結果（fetchedAt = 0）や期限切れはキャッシュせず、再マウントで再取得する。
	const now = Date.now();
	if (entry != null && entry.fetchedAt > 0 && now - entry.fetchedAt < CACHE_TTL_MS) putHidden(userId, entry);
}

async function flush(): Promise<void> {
	flushTimer = null;
	const userIds: string[] = [];
	const epoch = cacheEpoch;
	for (const userId of pendingUserIds) {
		if (userIds.length >= 100) break;
		if (inFlightUserIds.get(userId) !== epoch) userIds.push(userId);
	}
	for (const userId of userIds) {
		pendingUserIds.delete(userId);
		inFlightUserIds.set(userId, epoch);
	}
	if (userIds.length === 0) return;
	try {
		const active = await misskeyApi('calls/users/active-rooms', { userIds });
		if (epoch === cacheEpoch) {
			const activeByUserId = new Map(active.map(entry => [entry.userId, entry.roomId]));
			const fetchedAt = Date.now();
			for (const userId of userIds) {
				const entry = { roomId: activeByUserId.get(userId) ?? null, fetchedAt };
				pendingUserIds.delete(userId);
				if (observerCounts.has(userId)) {
					displayedRooms.set(userId, entry);
				} else {
					putHidden(userId, entry);
				}
			}
		}
	} catch {
		if (epoch === cacheEpoch) {
			for (const userId of userIds) {
				pendingUserIds.delete(userId);
				if (observerCounts.has(userId)) displayedRooms.set(userId, { roomId: null, fetchedAt: 0 });
			}
		}
	} finally {
		for (const userId of userIds) {
			if (inFlightUserIds.get(userId) === epoch) inFlightUserIds.delete(userId);
		}
		if (pendingUserIds.size > 0) scheduleFlush();
	}
}

function invalidateAll(): void {
	cacheEpoch++;
	displayedRooms.clear();
	hiddenRooms.clear();
	pendingUserIds.clear();
	for (const userId of observerCounts.keys()) pendingUserIds.add(userId);
	scheduleFlush();
}

function onStreamDisconnected(): void {
	streamDisconnected = true;
}

function onStreamConnected(): void {
	if (!streamDisconnected) return;
	streamDisconnected = false;
	invalidateAll();
}

function startStream(): void {
	if (streamStarted) return;
	streamStarted = true;
	const stream = useStream();
	stream.on('_disconnected_', onStreamDisconnected);
	stream.on('_connected_', onStreamConnected);
	const connection = stream.useChannel('callsRooms');
	connection.on('created', invalidateAll);
	connection.on('updated', invalidateAll);
}

export function useCallsUserRoom(userId: MaybeRefOrGetter<string>) {
	let retainedUserId: string | null = null;
	const stop = watch(() => toValue(userId), nextUserId => {
		if (retainedUserId === nextUserId) return;
		if (retainedUserId != null) release(retainedUserId);
		retainedUserId = nextUserId;
		retain(nextUserId);
	}, { immediate: true });
	onScopeDispose(() => {
		stop();
		if (retainedUserId != null) release(retainedUserId);
	});
	return computed(() => displayedRooms.get(toValue(userId))?.roomId ?? null);
}
