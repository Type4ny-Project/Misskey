/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { CallsMediaBindingNotFoundError, CallsMediaBindingService } from '@/core/calls/CallsMediaBindingService.js';

class ExpiringRedis {
	public now = 0;
	private values = new Map<string, { value: string | Set<string>; expiresAt: number }>();
	private read(key: string) {
		const entry = this.values.get(key);
		if (entry != null && entry.expiresAt <= this.now) {
			this.values.delete(key);
			return undefined;
		}
		return entry;
	}
	public async smembers(key: string) { return [...(this.read(key)?.value as Set<string> | undefined ?? [])]; }
	public async mget(keys: string[]) { return keys.map(key => this.read(key)?.value ?? null); }
	public async expire(key: string, ttl: number) { const entry = this.read(key); if (entry != null) entry.expiresAt = this.now + ttl; return entry == null ? 0 : 1; }
	public async del(key: string) { return this.values.delete(key) ? 1 : 0; }
	public async eval(_script: string, _keys: number, key: string, ttl: number) {
		const entry = this.read(key);
		if (entry == null || typeof entry.value !== 'string') return 'MISSING';
		const decoded = JSON.parse(entry.value) as { ready?: boolean };
		if (decoded.ready === true) return 'ALREADY';
		const encoded = JSON.stringify({ ...decoded, ready: true });
		this.values.set(key, { value: encoded, expiresAt: this.now + ttl });
		return encoded;
	}
	public pipeline() {
		const commands: Array<() => void> = [];
		return {
			set: (key: string, value: string, _mode: string, ttl: number) => commands.push(() => { this.values.set(key, { value, expiresAt: this.now + ttl }); }),
			sadd: (key: string, value: string) => commands.push(() => {
				let entry = this.read(key);
				if (entry == null) {
					entry = { value: new Set<string>(), expiresAt: Infinity };
					this.values.set(key, entry);
				}
				(entry.value as Set<string>).add(value);
			}),
			expire: (key: string, ttl: number) => commands.push(() => {
				const entry = this.read(key);
				if (entry != null) entry.expiresAt = this.now + ttl;
			}),
			exec: async () => { for (const command of commands) command(); },
		};
	}
}

describe('CallsMediaBindingService', () => {
	test('keeps listener subscriptions alive with heartbeats and detaches them for revocation', async () => {
		const redis = new ExpiringRedis();
		const service = new CallsMediaBindingService(redis as never, {} as never);
		await service.addSubscriptions('listener', 1, 'session', ['1', '2']);
		for (const time of [60, 120, 180]) {
			redis.now = time;
			await service.heartbeat('room', 'listener', 1);
		}
		expect(await service.clearSubscriptions('listener', 1)).toEqual([
			{ providerSessionId: 'session', providerMid: '1' }, { providerSessionId: 'session', providerMid: '2' },
		]);
		expect(await service.clearSubscriptions('listener', 1)).toEqual([]);
	});
	test('keeps a host discoverable past two minutes while heartbeats continue, then expires it', async () => {
		const redis = new ExpiringRedis();
		const service = new CallsMediaBindingService(redis as never, { gen: () => 'publication' } as never);
		const publication = await service.createPublication({
			roomId: 'room', participantId: 'host', connectionId: 'connection', generation: 1,
			applicationId: 'app', providerSessionId: 'session', providerTrackName: 'audio', providerMid: '0', mediaKind: 'audio', ready: true,
		});
		for (const time of [60, 120, 180]) {
			redis.now = time;
			await service.heartbeat('room', 'host', 1);
		}
		expect(await service.listRoomPublications('room')).toEqual([publication]);
		redis.now = 301;
		expect(await service.listRoomPublications('room')).toEqual([]);
	});

	test('markPublicationReady atomically transitions ready once and never resurrects a deleted publication', async () => {
		const redis = new ExpiringRedis();
		const service = new CallsMediaBindingService(redis as never, { gen: () => 'pub-1' } as never);
		await service.createPublication({
			roomId: 'room', participantId: 'speaker', connectionId: 'conn', generation: 1,
			applicationId: 'app', providerSessionId: 'session', providerTrackName: 'audio', providerMid: '0', mediaKind: 'audio', ready: false,
		});
		expect(await service.markPublicationReady('pub-1')).toMatchObject({ id: 'pub-1', ready: true });
		expect(await service.markPublicationReady('pub-1')).toBeNull();
		await redis.del('calls:publication:pub-1');
		await expect(service.markPublicationReady('pub-1')).rejects.toBeInstanceOf(CallsMediaBindingNotFoundError);
	});
});
