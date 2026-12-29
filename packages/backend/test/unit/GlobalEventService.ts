/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { Redis } from 'ioredis';
import type { Config } from '@/config.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { logManager } from '@/logging/logging-runtime.js';
import { allSettled } from '@/misc/promise-tracker.js';

const config = { host: 'events.test' } as Config;

describe('GlobalEventService', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('publishes events immediately and does not treat zero subscribers as an error', async () => {
		const write = vi.spyOn(logManager, 'write').mockImplementation(() => {});
		const publish = vi.fn().mockResolvedValue(0);
		const service = new GlobalEventService(config, { publish } as unknown as Redis);
		expect(service.publishMainStream('owner', 'readAllNotifications')).toBeUndefined();
		expect(publish.mock.calls).toEqual([['events.test', JSON.stringify({
			channel: 'mainStream:owner', message: { type: 'readAllNotifications', body: null },
		})]]);
		await allSettled();
		expect(write).not.toHaveBeenCalled();
	});

	test('handles a rejected publish without logging the channel or body, and keeps sending new events', async () => {
		const write = vi.spyOn(logManager, 'write').mockImplementation(() => {});
		const publish = vi.fn().mockRejectedValueOnce(new Error('private connection details')).mockResolvedValue(1);
		const service = new GlobalEventService(config, { publish } as unknown as Redis);
		service.publishDriveStream('private-owner', 'fileDeleted', 'private-file');
		await allSettled();
		service.publishMainStream('other', 'readAllAnnouncements');
		await allSettled();
		expect(publish).toHaveBeenCalledTimes(2);
		expect(publish.mock.calls[1][1]).toContain('readAllAnnouncements');
		expect(write).toHaveBeenCalledOnce();
		expect(write.mock.calls[0][0]).toMatchObject({ level: 'warn', message: 'Failed to publish a Redis event' });
		expect(JSON.stringify(write.mock.calls)).not.toContain('private');
	});

	test('observes a real ioredis rejection on a closed connection', async () => {
		const write = vi.spyOn(logManager, 'write').mockImplementation(() => {});
		const redis = new Redis({ lazyConnect: true });
		redis.disconnect();
		expect(redis.status).toBe('end');
		new GlobalEventService(config, redis).publishMainStream('owner', 'readAllNotifications');
		await allSettled();
		expect(write).toHaveBeenCalledOnce();
		expect(write.mock.calls[0][0].level).toBe('warn');
	});
});
