/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ref, watch } from 'vue';
import { retainCallsRoomConnection } from '@/composables/use-calls-room.js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import { miLocalStorage } from '@/local-storage.js';
import { toast } from '@/os.js';
import { misskeyApiKeepalive } from '@/utility/misskey-api.js';

export type CallsReconnectCandidate = {
	roomId: string;
	title: string;
	userId: string;
	reconnectToken: string;
	expiresAt: number;
};

const STORAGE_KEY = 'miux:calls-reconnect' as const;

function safeRemove(): void {
	try {
		miLocalStorage.removeItem(STORAGE_KEY);
	} catch {
		// localStorage can be unavailable in hardened browser modes.
	}
}

function loadCandidate(): CallsReconnectCandidate | null {
	let value: unknown;
	try {
		value = miLocalStorage.getItemAsJson(STORAGE_KEY);
	} catch {
		safeRemove();
		return null;
	}
	if (typeof value !== 'object' || value == null) return null;
	const candidate = value as Partial<CallsReconnectCandidate>;
	if (
		typeof candidate.roomId !== 'string'
		|| typeof candidate.title !== 'string'
		|| typeof candidate.userId !== 'string'
		|| typeof candidate.reconnectToken !== 'string'
		|| typeof candidate.expiresAt !== 'number'
		|| !Number.isFinite(candidate.expiresAt)
		|| candidate.userId !== $i?.id
		|| candidate.expiresAt <= Date.now()
	) {
		safeRemove();
		return null;
	}
	return candidate as CallsReconnectCandidate;
}

export function createCallsReconnectManager() {
	const candidate = ref<CallsReconnectCandidate | null>(null);
	const roomState = ref<'checking' | 'open' | 'unavailable'>('checking');
	const secondsRemaining = ref(0);

	let expiryTimer: number | null = null;
	let countdownTimer: number | null = null;
	let connection: ReturnType<typeof retainCallsRoomConnection> | null = null;
	let stopWatch: (() => void) | null = null;

	function disposeWatch(): void {
		stopWatch?.();
		stopWatch = null;
		connection?.dispose();
		connection = null;
	}

	function set(next: CallsReconnectCandidate | null): void {
		if (expiryTimer != null) window.clearTimeout(expiryTimer);
		if (countdownTimer != null) window.clearInterval(countdownTimer);
		disposeWatch();
		candidate.value = next;
		secondsRemaining.value = 0;
		roomState.value = 'checking';
		if (next == null) return;

		const updateCountdown = () => {
			secondsRemaining.value = Math.max(0, Math.ceil((next.expiresAt - Date.now()) / 1000));
		};
		updateCountdown();
		expiryTimer = window.setTimeout(() => dismiss(), Math.max(0, next.expiresAt - Date.now()));
		countdownTimer = window.setInterval(updateCountdown, 1000);
		connection = retainCallsRoomConnection(next.roomId);
		stopWatch = watch(connection.room, room => {
			if (room == null) return;
			if (room.state !== 'open') {
				if (connection?.endReason.value === 'host-timeout') toast(i18n.ts._calls.hostLeftRoomEnded);
				dismiss();
				return;
			}
			roomState.value = 'open';
		}, { immediate: true });
		void connection.refresh().catch(() => {
			roomState.value = 'unavailable';
			dismiss();
		});
	}

	function dismiss(): void {
		set(null);
		safeRemove();
	}

	function saveOnPageHide(roomId: string, title: string, identity: { connectionId: string; generation: number }): void {
		if ($i == null) return;
		const next: CallsReconnectCandidate = {
			roomId,
			title,
			userId: $i.id,
			reconnectToken: crypto.randomUUID(),
			expiresAt: Date.now() + 90_000,
		};
		misskeyApiKeepalive('calls/rooms/leave', {
			roomId,
			reconnectToken: next.reconnectToken,
			connectionId: identity.connectionId,
			generation: identity.generation,
		});
		try {
			miLocalStorage.setItemAsJson(STORAGE_KEY, next);
		} catch {
			// The transient leave must still be sent when storage is unavailable.
		}
	}

	set(loadCandidate());
	window.addEventListener('storage', (event: StorageEvent) => {
		if (event.key === STORAGE_KEY) set(loadCandidate());
	});

	return { candidate, roomState, secondsRemaining, dismiss, saveOnPageHide };
}
