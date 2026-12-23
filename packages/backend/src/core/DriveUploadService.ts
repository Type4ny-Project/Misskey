/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { Redis } from 'ioredis';
import type { Config } from '@/config.js';
import { DI } from '@/di-symbols.js';
import { resolveObjectStorage } from '@/misc/resolve-object-storage.js';
import type { MiMeta } from '@/models/Meta.js';
import { InternalStorageService } from './InternalStorageService.js';
import { S3Service } from './S3Service.js';

export const chunkSize = 5 * 1024 * 1024;
const sessionTtl = 60 * 30;
const cleanupKey = 'drive:chunk-upload:cleanup';
const ivLength = 12;
const tagLength = 16;

type UploadInfo = {
	userId: string;
	name: string;
	size: number;
	folderId: string | null;
	isSensitive: boolean;
	comment: string | null;
	force: boolean;
};

export type UploadSession = UploadInfo & {
	sessionId: string;
	secret: string;
	reservedId?: string;
};

function sessionKey(sessionId: string): string {
	return `drive:chunk-upload:v2:${sessionId}`;
}

@Injectable()
export class DriveUploadService {
	constructor(
		@Inject(DI.config) private config: Config,
		@Inject(DI.meta) private meta: MiMeta,
		@Inject(DI.redis) private redis: Redis,
		private internalStorageService: InternalStorageService,
		private s3Service: S3Service,
	) {
	}

	public async start(info: UploadInfo): Promise<string> {
		const sessionId = randomUUID();
		await this.saveSession({ ...info, sessionId, secret: randomBytes(32).toString('base64') });
		return sessionId;
	}

	public async saveSession(session: UploadSession): Promise<void> {
		const key = sessionKey(session.sessionId);
		await this.redis.multi()
			.hset(key, 'info', JSON.stringify(session))
			.expire(key, sessionTtl)
			.exec();
	}

	public async getSession(sessionId: string, userId: string): Promise<UploadSession | null> {
		const info = await this.redis.hget(sessionKey(sessionId), 'info');
		if (info == null) return null;
		const session = JSON.parse(info) as UploadSession;
		return session.userId === userId ? session : null;
	}

	public async saveChunk(session: UploadSession, index: number, path: string): Promise<number | null> {
		const key = sessionKey(session.sessionId);
		const storage = resolveObjectStorage(this.config, this.meta);
		const prefix = storage.objectStoragePrefix ? `${storage.objectStoragePrefix}/` : '';
		const id = `upload-${randomUUID()}`;
		const part = storage.useObjectStorage ? `s3:${prefix}${id}` : id;

		// ドライブのバケットが公開されていても、検査前のデータを直接読めないようにする。
		const iv = randomBytes(ivLength);
		const cipher = createCipheriv('aes-256-gcm', Buffer.from(session.secret, 'base64'), iv);
		cipher.setAAD(Buffer.from(String(index)));
		const body = Buffer.concat([iv, cipher.update(await fs.readFile(path)), cipher.final(), cipher.getAuthTag()]);

		// 書き込み中にPodが停止しても、後から回収できるよう先に登録する。
		await this.redis.zadd(cleanupKey, Date.now() + sessionTtl * 1000, `${session.sessionId}:${part}`);
		if (part.startsWith('s3:')) {
			await this.s3Service.getS3Client(this.meta).send(new PutObjectCommand({
				Bucket: storage.objectStorageBucket!,
				Key: part.slice(3),
				Body: body,
				CacheControl: 'no-store',
			}));
		} else {
			const destination = this.internalStorageService.resolvePath(part);
			await fs.mkdir(dirname(destination), { recursive: true });
			await fs.writeFile(destination, body, { flag: 'wx' });
		}

		// 最初に保存できたチャンクだけを採用し、遅れて届いた再送で確定済みの内容を変えない。
		const [uploaded, added] = await this.redis.eval(`
			if redis.call('HEXISTS', KEYS[1], 'info') == 0 then return {0, 0} end
			local added = redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])
			redis.call('EXPIRE', KEYS[1], ARGV[3])
			return {redis.call('HLEN', KEYS[1]) - 1, added}
		`, 1, key, index, part, sessionTtl) as [number, number];
		if (!added) await this.removePart(session.sessionId, part);
		return uploaded > 0 ? uploaded : null;
	}

	public async assemble(session: UploadSession, path: string): Promise<boolean> {
		const parts = await this.redis.hgetall(sessionKey(session.sessionId));
		const total = Math.ceil(session.size / chunkSize);
		if (Object.keys(parts).length !== total + 1) return false;

		const file = await fs.open(path, 'wx');
		try {
			for (let index = 0; index < total; index++) {
				const part = parts[index];
				if (part == null) return false;
				const body = await this.readPart(part);
				const expectedSize = Math.min(chunkSize, session.size - index * chunkSize);
				if (body == null || body.length !== expectedSize + ivLength + tagLength) return false;

				const decipher = createDecipheriv('aes-256-gcm', Buffer.from(session.secret, 'base64'), body.subarray(0, ivLength));
				decipher.setAAD(Buffer.from(String(index)));
				decipher.setAuthTag(body.subarray(-tagLength));
				const bytes = decipher.update(body.subarray(ivLength, -tagLength));
				decipher.final();
				await file.writeFile(bytes);
			}
			return (await file.stat()).size === session.size;
		} finally {
			await file.close();
		}
	}

	private async readPart(part: string): Promise<Uint8Array | undefined> {
		try {
			if (!part.startsWith('s3:')) return await fs.readFile(this.internalStorageService.resolvePath(part));
			const result = await this.s3Service.getS3Client(this.meta).send(new GetObjectCommand({
				Bucket: resolveObjectStorage(this.config, this.meta).objectStorageBucket!,
				Key: part.slice(3),
			}));
			return await result.Body?.transformToByteArray();
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as Error).name === 'NoSuchKey') return undefined;
			throw err;
		}
	}

	public async lockCommit(sessionId: string) {
		// 結合や動画処理中だけ延長し、Podが停止した場合はブラウザの再試行中に解放する。
		const key = `drive:chunk-upload:commit:${sessionId}`;
		const token = randomUUID();
		const leaseMs = 15000;
		for (let attempt = 0; attempt < 100; attempt++) {
			if (await this.redis.set(key, token, 'PX', leaseMs, 'NX') !== 'OK') {
				await delay(100);
				continue;
			}

			const renew = async () => {
				const held = await this.redis.eval(`
					if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
					return redis.call('PEXPIRE', KEYS[1], ARGV[2])
				`, 1, key, token, leaseMs);
				if (held !== 1) throw new Error('Upload commit lock was lost');
			};
			const timer = setInterval(() => void renew().catch(console.error), leaseMs / 3);
			return {
				renew,
				release: async () => {
					clearInterval(timer);
					await this.redis.eval(`
						if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
						return 0
					`, 1, key, token);
				},
			};
		}
		throw new Error('Upload commit is still in progress');
	}

	public async getResult(sessionId: string, userId: string): Promise<string | null> {
		const result = await this.redis.hget(sessionKey(sessionId), 'result');
		if (result == null) return null;
		const file = JSON.parse(result) as { userId: string; fileId: string };
		return file.userId === userId ? file.fileId : null;
	}

	public async finish(session: UploadSession, fileId?: string): Promise<void> {
		const key = sessionKey(session.sessionId);
		const parts = await this.redis.hgetall(key);
		const transaction = this.redis.multi().del(key);
		if (fileId != null) {
			transaction.hset(key, 'result', JSON.stringify({ userId: session.userId, fileId })).expire(key, sessionTtl);
		}
		await transaction.exec();

		// S3の削除待ちでコミット応答を遅らせない。未回収分は清掃ジョブが再試行する。
		void this.removeParts(session.sessionId, parts);
	}

	private async removeParts(sessionId: string, parts: Record<string, string>): Promise<void> {
		for (const [index, part] of Object.entries(parts)) {
			if (/^\d+$/.test(index)) await this.removePart(sessionId, part);
		}
	}

	private async removePart(sessionId: string, part: string): Promise<void> {
		try {
			if (part.startsWith('s3:')) {
				await this.s3Service.delete(this.meta, {
					Bucket: resolveObjectStorage(this.config, this.meta).objectStorageBucket!,
					Key: part.slice(3),
				});
			} else {
				await fs.rm(this.internalStorageService.resolvePath(part), { force: true });
			}
			await this.redis.zrem(cleanupKey, `${sessionId}:${part}`);
		} catch (err) {
			// 保存済みファイルには影響させず、次回の清掃で再試行する。
			console.error(err);
		}
	}

	public async cleanExpired(): Promise<void> {
		const now = Date.now();
		while (true) {
			const expired = await this.redis.zrangebyscore(cleanupKey, '-inf', now, 'LIMIT', 0, 100);
			if (expired.length === 0) return;
			for (const entry of expired) {
				const sessionId = entry.slice(0, entry.indexOf(':'));
				// まだ使用中のものや削除に失敗したものを同じジョブで取り直さない。
				await this.redis.zadd(cleanupKey, 'XX', now + sessionTtl * 1000, entry);
				if (await this.redis.hexists(sessionKey(sessionId), 'info')) continue;
				await this.removePart(sessionId, entry.slice(sessionId.length + 1));
			}
		}
	}
}
