/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setImmediate } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { IdService } from '@/core/IdService.js';
import { NotificationService } from '@/core/NotificationService.js';
import { bindThis } from '@/decorators.js';
import { DI } from '@/di-symbols.js';
import type { UsersRepository } from '@/models/_.js';
import { QueueLoggerService } from '../QueueLoggerService.js';

const TTL_SECONDS = 60 * 60 * 24 * 60;
const BATCH_SIZE = 500;

@Injectable()
export class NotifyAnnualStatsReadyProcessorService {
	constructor(
		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		private idService: IdService,
		private notificationService: NotificationService,
		private queueLoggerService: QueueLoggerService,
	) {}

	@bindThis
	public async process(): Promise<void> {
		const now = new Date();
		const january = now.getMonth() === 0 && now.getDate() <= 7;
		if (!january && !(now.getMonth() === 11 && now.getDate() >= 29)) return;

		const year = now.getFullYear() - (january ? 1 : 0);
		const prefix = `annualStatsReadyNotification:${year}:`;
		const doneKey = `${prefix}done`;
		if (await this.redisClient.exists(doneKey)) return;

		const logger = this.queueLoggerService.logger.createSubLogger('notify-annual-stats-ready');
		const endId = this.idService.genMin(new Date(year + 1, 0, 1).getTime());
		let cursor: string | null = null;
		let notified = 0;
		let failed = 0;
		let firstError: unknown;
		while (true) {
			const query = this.usersRepository.createQueryBuilder('user')
				.select('user.id', 'id')
				.where('user.host IS NULL')
				.andWhere('user.isSuspended = false')
				.andWhere('user.isHibernated = false')
				.andWhere('user.isDeleted = false')
				.andWhere('user.id < :endId', { endId })
				.orderBy('user.id', 'ASC')
				.limit(BATCH_SIZE);
			if (cursor != null) query.andWhere('user.id > :cursor', { cursor });
			const users = await query.getRawMany<{ id: string }>();
			if (users.length === 0) break;

			// 再開時に既送信者のプロフィールを読み直さない。並行実行時の排他は通知保存時の SET NX で行う。
			const keys = users.map(user => prefix + user.id);
			const sent = await this.redisClient.mget(...keys);
			for (const [i, user] of users.entries()) {
				if (sent[i] != null) continue;
				try {
					const notification = await this.notificationService.createAppNotificationOnce(user.id, {
						appAccessTokenId: null,
						customHeader: '年間 Stats',
						customBody: `${year}年の年間Statsを見られるようになりました！プロフィールの「Stats」タブで「年間」を選んでください。`,
						customIcon: null,
					}, { key: keys[i], ttlSeconds: TTL_SECONDS });
					if (notification != null) notified++;
				} catch (err) {
					// 1人の失敗で後続の全員に届かなくなるのを防ぐ。未送信の人は次の起動で再試行する。
					failed++;
					firstError ??= err;
				}
			}
			cursor = users[users.length - 1].id;
			if (users.length < BATCH_SIZE) break;
			await setImmediate();
		}

		if (failed > 0) {
			throw new Error(`Failed to notify annual stats to ${failed} users (notified=${notified}): ${firstError}`, { cause: firstError });
		}

		await this.redisClient.set(doneKey, '1', 'EX', TTL_SECONDS, 'NX');
		logger.succ(`Annual stats notifications completed. year=${year} notified=${notified}`);
	}
}
