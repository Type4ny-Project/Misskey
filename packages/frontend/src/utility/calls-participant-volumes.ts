/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { markRaw, shallowRef } from 'vue';
import { Pizzax } from '@/lib/pizzax.js';

export type CallsParticipantVolumeStore = Pizzax<{
	participantVolumes: {
		where: 'account';
		default: Record<string, number>;
	};
}>;

let callsParticipantVolumeStore: CallsParticipantVolumeStore | null = null;

export function getCallsParticipantVolumeStore(): CallsParticipantVolumeStore {
	if (callsParticipantVolumeStore != null) return callsParticipantVolumeStore;

	callsParticipantVolumeStore = markRaw(new Pizzax('calls', {
		participantVolumes: {
			where: 'account',
			default: {} as Record<string, number>,
		},
	}));
	return callsParticipantVolumeStore;
}

function clampVolume(volume: number): number {
	return Number.isFinite(volume) ? Math.max(0, Math.min(100, volume)) : 100;
}

function normalizeEntries(stored: unknown): Array<[string, number]> {
	if (stored == null || typeof stored !== 'object' || Array.isArray(stored)) return [];
	return Object.entries(stored).flatMap(([userId, volume]) => {
		if (typeof volume !== 'number') return [];
		const clamped = clampVolume(volume);
		return clamped === 100 ? [] : [[userId, clamped] as const];
	});
}

export function createCallsParticipantVolumeManager(onChange: () => void) {
	const volumes = shallowRef(new Map<string, number>());
	const pending = new Map<string, number | null>();
	let loadStarted = false;
	let ready = false;

	function save(): void {
		void getCallsParticipantVolumeStore().set('participantVolumes', Object.fromEntries(volumes.value)).catch(error => {
			console.warn('[Calls] Participant volume save failed', error);
		});
	}

	function hydrate(stored: unknown): void {
		const next = new Map(normalizeEntries(stored));
		for (const [userId, volume] of pending) {
			if (volume == null) next.delete(userId);
			else next.set(userId, volume);
		}
		const shouldSave = pending.size > 0;
		pending.clear();
		volumes.value = next;
		ready = true;
		if (shouldSave) save();
		onChange();
	}

	function ensureLoaded(): CallsParticipantVolumeStore {
		const store = getCallsParticipantVolumeStore();
		if (loadStarted) return store;
		loadStarted = true;
		void store.loaded.then(
			() => hydrate(store.s.participantVolumes),
			error => {
				console.warn('[Calls] Participant volume load failed', error);
				hydrate(store.s.participantVolumes);
			},
		);
		return store;
	}

	return {
		get ready(): boolean { return ready; },
		ensureLoaded,
		get(userId: string): number {
			return volumes.value.get(userId) ?? 100;
		},
		set(userId: string, volume: number): void {
			const clamped = clampVolume(volume);
			const next = new Map(volumes.value);
			if (clamped === 100) next.delete(userId);
			else next.set(userId, clamped);
			volumes.value = next;
			if (!ready) {
				ensureLoaded();
				pending.set(userId, clamped === 100 ? null : clamped);
			} else {
				save();
			}
			onChange();
		},
	};
}
