/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setImmediate } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { RedisSingleCache } from '@/misc/cache.js';

function setup() {
	const redis = { get: vi.fn().mockResolvedValue(null), set: vi.fn() };
	const fetcher = vi.fn<() => Promise<string>>();
	const cache = new RedisSingleCache<string>(redis as never, 'localEmojis', {
		lifetime: 60000,
		memoryCacheLifetime: 1000,
		fetcher,
		toRedisConverter: value => value,
		fromRedisConverter: value => value,
	});
	return { cache, redis, fetcher };
}

test('concurrent misses share one read and retry after failure', async () => {
	const { cache, redis, fetcher } = setup();
	fetcher.mockRejectedValueOnce(new Error('failed')).mockResolvedValueOnce('ok');
	const requests = () => Promise.all(Array.from({ length: 50 }, () => cache.fetch()));
	await expect(requests()).rejects.toThrow('failed');
	await expect(requests()).resolves.toEqual(Array(50).fill('ok'));
	expect(redis.get).toHaveBeenCalledTimes(2);
	expect(fetcher).toHaveBeenCalledTimes(2);
	expect(redis.set).toHaveBeenCalledTimes(1);
});

test('invalidation separates requests and prevents an older fetch overwriting the latest data', async () => {
	const { cache, redis, fetcher } = setup();
	const old = Promise.withResolvers<string>();
	fetcher.mockReturnValueOnce(old.promise).mockResolvedValueOnce('new');
	const first = cache.fetch();
	await setImmediate();
	cache.clearMemoryCache();
	await expect(cache.fetch()).resolves.toBe('new');
	old.resolve('old');
	await expect(first).resolves.toBe('old');
	await expect(cache.fetch()).resolves.toBe('new');
	expect(redis.set).toHaveBeenCalledTimes(1);
});
