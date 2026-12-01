/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';

const registry = vi.hoisted(() => ({
	api: vi.fn(),
	saved: {} as Record<string, unknown>,
}));

vi.mock('@/i.js', () => ({ $i: { id: 'user-a' } }));
vi.mock('@/store.js', () => ({ store: { ready: Promise.resolve() } }));
vi.mock('@/utility/idb-proxy.js', () => ({
	get: async () => undefined,
	set: async () => undefined,
}));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: registry.api }));

describe('Calls participant volume store', () => {
	beforeEach(() => {
		vi.resetModules();
		registry.saved = {};
		registry.api.mockReset().mockImplementation(async (endpoint: string, payload: { key?: string; value?: unknown }) => {
			if (endpoint === 'i/registry/set' && payload.key != null) registry.saved[payload.key] = payload.value;
			if (endpoint === 'i/registry/get-all') return { ...registry.saved };
			return {};
		});
	});

	test('reads and writes account registry without dropping entries', async () => {
		vi.useFakeTimers();
		const { getCallsParticipantVolumeStore } = await import('@/utility/calls-participant-volumes.js');
		const store = getCallsParticipantVolumeStore();
		await vi.advanceTimersByTimeAsync(1);
		await store.loaded;

		expect(registry.api).toHaveBeenCalledWith('i/registry/get-all', { scope: ['client', 'calls'] });
		const volumes = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`user-${index}`, index === 0 ? 0 : 15]));
		await store.set('participantVolumes', volumes);

		expect(registry.api).toHaveBeenCalledWith('i/registry/set', {
			scope: ['client', 'calls'],
			key: 'participantVolumes',
			value: volumes,
		});
		expect(Object.keys(registry.saved.participantVolumes as Record<string, number>)).toHaveLength(101);
		expect((registry.saved.participantVolumes as Record<string, number>)['user-0']).toBe(0);
		vi.useRealTimers();
	});
});
