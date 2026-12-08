/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import Redis from 'ioredis';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';

@Injectable()
export class CallsTurnCredentialStoreService {
	constructor(
		@Inject(DI.config) private config: Config,
		@Inject(DI.redis) private redis: Redis.Redis,
	) {}

	public async register(username: string, participantId: string, roomId: string, userId: string, expiresAt: string, ttl: number): Promise<void> {
		// Keep previous TURN credentials valid until their short TTL expires so active relays do not drop on refresh.
		const participantKey = this.participantKey(participantId);
		const now = Date.now();
		const expiresAtMs = Number.isFinite(Date.parse(expiresAt)) ? Date.parse(expiresAt) : now + ttl * 1000;
		const pipeline = this.redis.pipeline();
		pipeline.set(`calls:turn:${username}`, JSON.stringify({ roomId, participantId, userId, expiresAt }), 'EX', ttl);
		pipeline.zremrangebyscore(participantKey, '-inf', now);
		pipeline.zadd(participantKey, expiresAtMs, username);
		pipeline.expire(participantKey, ttl);
		await pipeline.exec();
	}

	public async revokeParticipant(participantId: string): Promise<void> {
		const participantKey = this.participantKey(participantId);
		const legacyKey = `calls:turn-participant:${participantId}`;
		await this.redis.zremrangebyscore(participantKey, '-inf', Date.now());
		const [usernames, legacyUsername] = await Promise.all([
			this.redis.zrange(participantKey, 0, -1),
			this.redis.get(legacyKey),
		]);
		const allUsernames = new Set(usernames);
		if (legacyUsername != null) allUsernames.add(legacyUsername);
		const results = await Promise.allSettled([...allUsernames].map(username => this.revokeUsername(username, participantId)));
		const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
		if (failed != null) throw failed.reason;
		// Only clear container keys once every credential has been revoked so failures can be retried.
		const pipeline = this.redis.pipeline();
		pipeline.del(participantKey);
		pipeline.del(legacyKey);
		await pipeline.exec();
	}

	public async revokeUsername(username: string, participantId?: string): Promise<void> {
		const turn = this.config.cloudflareRealtime?.turn;
		if (turn != null) {
			const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(turn.tokenId)}/credentials/${encodeURIComponent(username)}/revoke`, {
				method: 'POST', headers: { Authorization: `Bearer ${turn.apiToken}` }, signal: AbortSignal.timeout(10_000),
			});
			// A 404 means the TURN credential has already expired or been revoked.
			if (!response.ok && response.status !== 404) throw new Error(`Cloudflare TURN credential revocation failed with status ${response.status}`);
		}
		const pipeline = this.redis.pipeline();
		pipeline.del(`calls:turn:${username}`);
		if (participantId != null) {
			pipeline.zrem(this.participantKey(participantId), username);
			pipeline.del(`calls:turn-participant:${participantId}`);
		}
		await pipeline.exec();
	}

	private participantKey(participantId: string): string {
		return `calls:turn-participants-z:${participantId}`;
	}
}
