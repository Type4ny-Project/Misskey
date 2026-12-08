/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as Redis from 'ioredis';
import type { Config } from '@/config.js';
import { CallsTurnCredentialStoreService } from '@/core/calls/CallsTurnCredentialStoreService.js';

class FakeRedis {
	public values = new Map<string, string>();
	public zsets = new Map<string, Map<string, number>>();
	public async zrange(key: string) { return [...(this.zsets.get(key)?.keys() ?? [])]; }
	public async del(key: string) { this.values.delete(key); this.zsets.delete(key); return 1; }
	public async zremrangebyscore(key: string, _min: string | number, max: number) {
		const zset = this.zsets.get(key);
		if (zset == null) return 0;
		let removed = 0;
		for (const [member, score] of [...zset.entries()]) {
			if (score <= max) { zset.delete(member); removed += 1; }
		}
		return removed;
	}
	public pipeline() {
		const operations: Array<() => void> = [];
		const pipeline = {
			set: (key: string, value: string) => { operations.push(() => this.values.set(key, value)); return pipeline; },
			zadd: (key: string, score: number, value: string) => {
				operations.push(() => {
					const zset = this.zsets.get(key) ?? new Map<string, number>();
					zset.set(value, score);
					this.zsets.set(key, zset);
				});
				return pipeline;
			},
			zrem: (key: string, value: string) => { operations.push(() => this.zsets.get(key)?.delete(value)); return pipeline; },
			zremrangebyscore: (key: string, _min: string | number, max: number) => {
				operations.push(() => {
					const zset = this.zsets.get(key);
					if (zset == null) return;
					for (const [member, score] of [...zset.entries()]) {
						if (score <= max) zset.delete(member);
					}
				});
				return pipeline;
			},
			expire: () => pipeline,
			del: (key: string) => { operations.push(() => { this.values.delete(key); this.zsets.delete(key); }); return pipeline; },
			exec: async () => { operations.forEach(operation => operation()); return []; },
		};
		return pipeline;
	}
}

const config = { cloudflareRealtime: { enabled: true, appId: 'app', appSecret: 'secret', turn: { tokenId: 'turn-key', apiToken: 'turn-token', ttl: 60 } } } as Config;

describe('CallsTurnCredentialStoreService', () => {
	afterEach(() => vi.unstubAllGlobals());

	test('keeps active TURN credentials alive across refresh and prunes expired entries before revoking', async () => {
		const redis = new FakeRedis();
		const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
		vi.stubGlobal('fetch', fetchMock);
		const service = new CallsTurnCredentialStoreService(config, redis as unknown as Redis.Redis);

		await service.register('expired-user', 'participant-a', 'room-a', 'user-a', new Date(Date.now() - 1_000).toISOString(), 60);
		await service.register('old-user', 'participant-a', 'room-a', 'user-a', new Date(Date.now() + 60_000).toISOString(), 60);
		await service.register('new-user', 'participant-a', 'room-a', 'user-a', new Date(Date.now() + 60_000).toISOString(), 60);

		expect(fetchMock).not.toHaveBeenCalled();
		expect([...(redis.zsets.get('calls:turn-participants:participant-a')?.keys() ?? [])]).toEqual(['old-user', 'new-user']);

		await service.revokeParticipant('participant-a');

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/credentials/old-user/revoke'), expect.anything());
		expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/credentials/new-user/revoke'), expect.anything());
		expect(redis.zsets.has('calls:turn-participants:participant-a')).toBe(false);
		expect(redis.values.has('calls:turn:old-user')).toBe(false);
		expect(redis.values.has('calls:turn:new-user')).toBe(false);
	});

	test('retains failed TURN credentials in Redis so participant revocation can be retried', async () => {
		const redis = new FakeRedis();
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(new Response(null, { status: 204 }))
			.mockRejectedValueOnce(new Error('network'))
			.mockResolvedValueOnce(new Response(null, { status: 204 }));
		vi.stubGlobal('fetch', fetchMock);
		const service = new CallsTurnCredentialStoreService(config, redis as unknown as Redis.Redis);

		await service.register('ok-user', 'participant-a', 'room-a', 'user-a', new Date(Date.now() + 60_000).toISOString(), 60);
		await service.register('retry-user', 'participant-a', 'room-a', 'user-a', new Date(Date.now() + 60_000).toISOString(), 60);

		await expect(service.revokeParticipant('participant-a')).rejects.toThrow('network');
		expect(redis.values.has('calls:turn:ok-user')).toBe(false);
		expect(redis.values.has('calls:turn:retry-user')).toBe(true);
		expect([...(redis.zsets.get('calls:turn-participants:participant-a')?.keys() ?? [])]).toEqual(['retry-user']);

		await service.revokeParticipant('participant-a');
		expect(redis.values.has('calls:turn:retry-user')).toBe(false);
		expect(redis.zsets.has('calls:turn-participants:participant-a')).toBe(false);
	});

	test('treats a non-success provider revoke response as a failure and retains credential state', async () => {
		const redis = new FakeRedis();
		redis.values.set('calls:turn:turn-user', '{}');
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
		const service = new CallsTurnCredentialStoreService(config, redis as unknown as Redis.Redis);

		await expect(service.revokeUsername('turn-user')).rejects.toThrow('status 503');
		expect(redis.values.has('calls:turn:turn-user')).toBe(true);
	});

	test('treats a 404 provider revoke response as already expired and cleans local state', async () => {
		const redis = new FakeRedis();
		const service = new CallsTurnCredentialStoreService(config, redis as unknown as Redis.Redis);
		await service.register('gone-user', 'participant-a', 'room-a', 'user-a', new Date(Date.now() + 60_000).toISOString(), 60);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
		await service.revokeParticipant('participant-a');
		expect(redis.values.has('calls:turn:gone-user')).toBe(false);
		expect(redis.zsets.has('calls:turn-participants:participant-a')).toBe(false);
	});
});
