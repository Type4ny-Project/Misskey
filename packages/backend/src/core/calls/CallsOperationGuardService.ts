/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import Redis from 'ioredis';
import { DI } from '@/di-symbols.js';

export class CallsOperationInProgressError extends Error {}
export class CallsOperationRateLimitError extends Error {}
export class CallsOperationPayloadMismatchError extends Error {}

type CallsOperationScope = {
	userId: string;
	applicationId: string;
	roomId: string;
	operation: string;
	operationId: string;
	payload?: unknown;
};

type CachedOperationResult<T> = {
	hash: string;
	hasValue: boolean;
	value: T | null;
};

@Injectable()
export class CallsOperationGuardService {
	private static readonly resultTtlSeconds = 300;
	private static readonly rateWindowSeconds = 60;

	constructor(@Inject(DI.redis) private redis: Redis.Redis) {}

	public async execute<T>(scope: CallsOperationScope, operation: () => Promise<T>): Promise<T> {
		const resultKey = this.resultKey(scope);
		const payloadHash = this.hashPayload(scope.payload);
		const cached = await this.redis.get(resultKey);
		if (cached != null) return this.unwrapCached<T>(cached, payloadHash);

		await this.assertRateLimits(scope);
		const lockKey = `${resultKey}:lock`;
		const locked = await this.redis.set(lockKey, '1', 'EX', 30, 'NX');
		if (locked !== 'OK') {
			const completed = await this.redis.get(resultKey);
			if (completed != null) return this.unwrapCached<T>(completed, payloadHash);
			throw new CallsOperationInProgressError();
		}

		try {
			const result = await operation();
			const entry: CachedOperationResult<T> = {
				hash: payloadHash,
				hasValue: result !== undefined,
				value: result === undefined ? null : result,
			};
			await this.redis.set(resultKey, JSON.stringify(entry), 'EX', CallsOperationGuardService.resultTtlSeconds);
			return result;
		} finally {
			await this.redis.del(lockKey);
		}
	}

	private hashPayload(payload: unknown): string {
		return createHash('sha256').update(JSON.stringify(this.canonicalize(payload ?? null))).digest('hex');
	}

	private canonicalize(value: unknown): unknown {
		if (Array.isArray(value)) return value.map(item => this.canonicalize(item));
		if (value !== null && typeof value === 'object') {
			const record = value as Record<string, unknown>;
			return Object.fromEntries(Object.keys(record).sort().map(key => [key, this.canonicalize(record[key])]));
		}
		return value;
	}

	private unwrapCached<T>(raw: string, expectedHash: string): T {
		const parsed = JSON.parse(raw) as CachedOperationResult<T>;
		if (parsed.hash !== expectedHash) throw new CallsOperationPayloadMismatchError();
		return (parsed.hasValue ? parsed.value : undefined) as T;
	}

	private async assertRateLimits(scope: CallsOperationScope): Promise<void> {
		const limits = [
			[`calls:rate:user:${scope.userId}`, 120],
			[`calls:rate:app:${scope.applicationId}`, 240],
			[`calls:rate:room:${scope.roomId}`, 600],
			['calls:rate:instance', 2000],
		] as const;
		for (const [key, limit] of limits) {
			const count = await this.redis.incr(key);
			if (count === 1) await this.redis.expire(key, CallsOperationGuardService.rateWindowSeconds);
			if (count > limit) throw new CallsOperationRateLimitError();
		}
	}

	private resultKey(scope: CallsOperationScope): string {
		return `calls:operation:${scope.applicationId}:${scope.userId}:${scope.roomId}:${scope.operation}:${scope.operationId}`;
	}
}
