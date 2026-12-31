/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { mock, mockDeep } from 'vitest-mock-extended';
import { initTestDb } from '../../../utils.js';
import { loadConfig } from '@/config.js';
import type { CacheService } from '@/core/CacheService.js';
import { IdService } from '@/core/IdService.js';
import { NotificationService } from '@/core/NotificationService.js';
import { QueueService } from '@/core/QueueService.js';
import type { NotificationEntityService } from '@/core/entities/NotificationEntityService.js';
import { miRepository, type MiRepository, MiUser, type UsersRepository } from '@/models/_.js';
import { queueRedisOptions } from '@/queue/const.js';
import { NotifyAnnualStatsReadyProcessorService } from '@/queue/processors/NotifyAnnualStatsReadyProcessorService.js';
import type { QueueLoggerService } from '@/queue/QueueLoggerService.js';
import type { DataSource } from 'typeorm';

const config = loadConfig();
const ids = new IdService(config);
const prefix = 'annualStatsReadyNotification:2026:';
const timeline = (id: string) => `notificationTimeline:${id}`;
const userId = (index: number) => ids.genMin(new Date(2026, 0, 1).getTime() + index * 1000);
const date = (month: number, day: number) => new Date(month === 12 ? 2026 : 2027, month - 1, day);
let db: DataSource;
let users: UsersRepository;
let redis: Redis;
let other: Redis;
const services: NotificationService[] = [];
const pack = vi.fn();

function processor(client = redis) {
	const cache = mockDeep<CacheService>();
	cache.userProfileCache.fetch.mockResolvedValue({ notificationRecieveConfig: {} } as never);
	const notifications = new NotificationService(config, client, users, mock<NotificationEntityService>({ pack }),
		mock(), ids, mock(), mock(), cache, mock());
	services.push(notifications);
	const logger = mockDeep<QueueLoggerService>();
	logger.logger.createSubLogger.mockReturnValue(mock());
	return new NotifyAnnualStatsReadyProcessorService(client, users, ids, notifications, logger);
}

async function insertUsers(...rows: Partial<MiUser>[]) {
	await users.insert(rows.map((row, i) => ({
		id: userId(i), username: `annual${i}`, usernameLower: `annual${i}`, ...row,
	})));
}

beforeAll(async () => {
	db = await initTestDb();
	users = db.getRepository(MiUser).extend(miRepository as MiRepository<MiUser>);
});

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'], now: date(12, 29) });
	redis = new Redis({ ...config.redis, keyPrefix: `${config.redis.keyPrefix}${randomUUID()}:` });
	other = redis.duplicate();
	pack.mockReset().mockResolvedValue({ type: 'app' });
});

afterEach(async () => {
	vi.useRealTimers();
	for (const service of services.splice(0)) service.dispose();
	const rows = await users.find({ select: { id: true } });
	await redis.del(prefix + 'done', ...rows.flatMap(({ id }) => [timeline(id), prefix + id]));
	await Promise.all([redis.quit(), other.quit()]);
	await users.createQueryBuilder().delete().execute();
});

afterAll(async () => {
	await db.destroy();
});

test.each([[12, 28], [1, 8], [6, 30]])('期間外の %i/%i はRedisにもDBにもアクセスしない', async (month, day) => {
	vi.setSystemTime(date(month, day));
	const service = processor();
	const exists = vi.spyOn(redis, 'exists');
	const query = vi.spyOn(users, 'createQueryBuilder');
	await service.process();
	expect(exists).not.toHaveBeenCalled();
	expect(query).not.toHaveBeenCalled();
});

test.each([[12, 29], [12, 31], [1, 1], [1, 7]])('%i/%i に対象年のローカルユーザーとbotだけに送る', async (month, day) => {
	vi.setSystemTime(date(month, day));
	const nextYear = ids.genMin(date(1, 1).getTime());
	await insertUsers({}, { isBot: true }, { isHibernated: true }, { isSuspended: true },
		{ isDeleted: true }, { host: 'remote.example' }, { id: nextYear });
	await processor().process();
	expect(pack).toHaveBeenCalledTimes(2);
	for (const id of [userId(0), userId(1)]) {
		const [[, fields]] = await redis.xrange(timeline(id), '-', '+');
		expect(JSON.parse(fields[1])).toMatchObject({
			type: 'app', appAccessTokenId: null, customIcon: null, customHeader: '年間 Stats',
			customBody: '2026年の年間Statsを見られるようになりました！プロフィールの「Stats」タブで「年間」を選んでください。',
		});
		expect(await redis.ttl(prefix + id)).toBeGreaterThanOrEqual(60 * 86400 - 5);
	}
	expect(await redis.ttl(prefix + 'done')).toBeGreaterThanOrEqual(60 * 86400 - 5);
	const query = vi.spyOn(users, 'createQueryBuilder');
	vi.setSystemTime(date(1, 7));
	await processor(other).process();
	expect(query).not.toHaveBeenCalled();
});

test('別接続のワーカーが同時に2バッチ処理しても1人1件だけ保存する', async () => {
	await insertUsers(...Array.from({ length: 501 }, () => ({})));
	await Promise.all([processor().process(), processor(other).process()]);
	expect(pack).toHaveBeenCalledTimes(501);
	const pipeline = redis.pipeline();
	for (let i = 0; i < 501; i++) pipeline.xlen(timeline(userId(i)));
	expect(await pipeline.exec()).toEqual(Array(501).fill([null, 1]));
});

test('13テナントで同じユーザーIDでも送信済み・完了キーを共有しない', async () => {
	await insertUsers({ isBot: true });
	const tenants = Array.from({ length: 13 }, (_, i) => redis.duplicate({ keyPrefix: `${redis.options.keyPrefix}${i}:` }));
	const id = userId(0);
	try {
		await Promise.all(tenants.map(client => processor(client).process()));
		vi.setSystemTime(date(1, 1));
		await Promise.all(tenants.map(client => processor(client).process()));
		for (const client of tenants) {
			expect(await client.xlen(timeline(id))).toBe(1);
			expect(await client.exists(prefix + id, prefix + 'done')).toBe(2);
		}
	} finally {
		await Promise.all(tenants.map(async client => {
			await client.del(prefix + 'done', prefix + id, timeline(id));
			await client.quit();
		}));
	}
});

test('SET NX 後に XADD が失敗したら予約を戻し、後続には送り、次の時間に失敗した人だけ再試行する', async () => {
	await insertUsers({}, {}, {});
	const failed = timeline(userId(1));
	await redis.set(failed, 'wrong type');
	await expect(processor().process()).rejects.toThrow(/WRONGTYPE/);
	expect(await redis.exists(prefix + 'done', prefix + userId(1))).toBe(0);
	expect(await redis.xlen(timeline(userId(0)))).toBe(1);
	expect(await redis.xlen(timeline(userId(2)))).toBe(1);
	await redis.del(failed);
	vi.setSystemTime(new Date(2026, 11, 29, 1));
	await processor(other).process();
	for (let i = 0; i < 3; i++) expect(await redis.xlen(timeline(userId(i)))).toBe(1);
	expect(await redis.exists(prefix + 'done')).toBe(1);
});

test('保存後に配信処理が失敗しても同じ通知を作り直さない', async () => {
	await insertUsers({}, {});
	pack.mockRejectedValueOnce(new Error('packing failed'));
	await expect(processor().process()).rejects.toThrow('packing failed');
	expect(await redis.exists(prefix + 'done')).toBe(0);
	expect(await redis.exists(prefix + userId(0))).toBe(1);
	await processor(other).process();
	expect(await redis.xlen(timeline(userId(0)))).toBe(1);
	expect(await redis.xlen(timeline(userId(1)))).toBe(1);
	expect(await redis.exists(prefix + 'done')).toBe(1);
});

test('旧ワーカーが未知のジョブとして失敗しても、次の毎時0分のジョブを新版で処理できる', async () => {
	await insertUsers({});
	const options = { connection: queueRedisOptions(config), prefix: randomUUID() };
	const queue = new Queue('system', options);
	const name = 'notifyAnnualStatsReady';
	const old = new Worker('system', async job => {
		throw new Error(`unrecognized job type ${job.name} for system`);
	}, options);
	let current: Worker | undefined;
	try {
		const registration = vi.spyOn(queue, 'upsertJobScheduler');
		new QueueService(config, queue, mock(), mock(), mock(), mock(), mock(), mock(), mock(), mock(), mock());
		await Promise.all(registration.mock.results.map(result => result.value));
		const first = (await queue.getDelayed()).find(job => job.name === name)!;
		expect((await queue.getJobScheduler(name))?.pattern).toBe('0 * * * *');
		const failed = once(old, 'failed');
		await first.promote();
		const [, error] = await failed;
		expect(error.message).toContain(`unrecognized job type ${name}`);
		await old.close();
		expect(await redis.exists(prefix + 'done', prefix + userId(0))).toBe(0);
		const next = (await queue.getDelayed()).find(job => job.name === name)!;
		expect(next.opts.prevMillis! - first.opts.prevMillis!).toBe(3600000);
		const service = processor();
		current = new Worker('system', async job => {
			if (job.name === name) await service.process();
		}, options);
		const completed = once(current, 'completed');
		await next.promote();
		await completed;
		expect(await redis.xlen(timeline(userId(0)))).toBe(1);
	} finally {
		await old.close();
		await current?.close();
		await queue.obliterate({ force: true });
		await queue.close();
	}
});
