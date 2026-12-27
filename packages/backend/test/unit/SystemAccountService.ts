/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { TestingModule } from '@nestjs/testing';
import type { DataSource } from 'typeorm';
import { GlobalModule } from '@/GlobalModule.js';
import { IdService } from '@/core/IdService.js';
import { SystemAccountService } from '@/core/SystemAccountService.js';
import { DI } from '@/di-symbols.js';
import { MiSystemAccount, MiUsedUsername, MiUser, MiUserKeypair, MiUserProfile } from '@/models/_.js';
import type { SystemAccountsRepository } from '@/models/_.js';
import type { MiLocalUser } from '@/models/User.js';

describe('SystemAccountService', () => {
	let app: TestingModule;
	let service: SystemAccountService;

	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule],
			providers: [IdService, SystemAccountService, { provide: 'worker', useClass: SystemAccountService }],
		}).compile();
		service = app.get(SystemAccountService);
	});

	afterAll(async () => {
		await app.close();
	});

	test('independent workers return the same complete proxy account on first use', async () => {
		const db = app.get<DataSource>(DI.db);
		const worker = app.get<SystemAccountService>('worker');
		let pending!: Promise<PromiseSettledResult<MiLocalUser>[]>;
		try {
			await db.transaction(async manager => {
				// 既存ユーザーの検索は許可し、両方の作成処理が始まるまで INSERT を待たせる。
				await manager.query('LOCK TABLE "user" IN SHARE MODE');
				pending = Promise.allSettled([service.fetch('proxy'), worker.fetch('proxy')]);
				await vi.waitFor(async () => {
					const waiting = await manager.query(`
						SELECT DISTINCT pid FROM pg_locks
						WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
						AND (relation = '"user"'::regclass OR locktype = 'advisory')
					`);
					expect(waiting).toHaveLength(2);
				}, { timeout: 5000 });
			});
		} finally {
			await pending;
		}

		const [first, second] = await pending;
		if (first.status === 'rejected') throw first.reason;
		if (second.status === 'rejected') throw second.reason;
		const userId = first.value.id;
		expect(second.value.id).toBe(userId);
		expect(await db.getRepository(MiUser).countBy({ usernameLower: 'system.proxy' })).toBe(1);
		expect(await db.getRepository(MiSystemAccount).countBy({ type: 'proxy', userId })).toBe(1);
		expect(await db.getRepository(MiUserProfile).countBy({ userId })).toBe(1);
		expect(await db.getRepository(MiUserKeypair).countBy({ userId })).toBe(1);
		expect(await db.getRepository(MiUsedUsername).countBy({ username: 'system.proxy' })).toBe(1);
	});

	test('shares a pending lookup by type and allows retry after an error', async () => {
		const repo = app.get<SystemAccountsRepository>(DI.systemAccountsRepository);
		const failure = new Error('lookup failed');
		const lookup = vi.spyOn(repo, 'findOne').mockRejectedValueOnce(failure);
		const attempts = await Promise.allSettled([service.fetch('actor'), service.fetch('actor')]);
		expect(attempts.map(r => r.status === 'rejected' && r.reason === failure)).toEqual([true, true]);
		expect(lookup).toHaveBeenCalledTimes(1);

		// actor の検索が完了する前に、別の種類の relay の検索が始まることを確認する。
		const blocked = Promise.withResolvers<MiSystemAccount | null>();
		lookup.mockReturnValueOnce(blocked.promise);
		const pending = Promise.all([
			service.fetch('actor'), service.fetch('relay'), service.fetch('actor'),
		]);
		try {
			await vi.waitFor(() => {
				expect(lookup).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: { type: 'actor' } }));
				expect(lookup).toHaveBeenNthCalledWith(3, expect.objectContaining({ where: { type: 'relay' } }));
			});
		} finally {
			blocked.resolve(null);
			await pending;
		}

		const [actor, relay, sameActor] = await pending;
		expect(actor.username).toBe('system.actor');
		expect(relay.username).toBe('system.relay');
		expect(sameActor.id).toBe(actor.id);
		expect((await service.fetch('actor')).id).toBe(actor.id);
		expect(lookup).toHaveBeenCalledTimes(3);
	});
});
