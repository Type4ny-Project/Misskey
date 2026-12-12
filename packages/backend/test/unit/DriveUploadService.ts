/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { loadConfig } from '@/config.js';
import { chunkSize, DriveUploadService } from '@/core/DriveUploadService.js';
import { IdService } from '@/core/IdService.js';
import { InternalStorageService } from '@/core/InternalStorageService.js';
import { DEFAULT_POLICIES, type RoleService } from '@/core/RoleService.js';
import type { DriveService } from '@/core/DriveService.js';
import type { S3Service } from '@/core/S3Service.js';
import type { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import type { DriveFilesRepository, MiDriveFile, MiMeta } from '@/models/_.js';
import type { MiLocalUser } from '@/models/User.js';
import UploadInit from '@/server/api/endpoints/drive/files/upload-init.js';
import UploadChunk from '@/server/api/endpoints/drive/files/upload-chunk.js';
import UploadCommit from '@/server/api/endpoints/drive/files/upload-commit.js';

describe('Chunked drive uploads', () => {
	const config = loadConfig();
	const alice = mock<MiLocalUser>({ id: 'alice' });
	const bob = mock<MiLocalUser>({ id: 'bob' });
	const objects = new Map<string, Buffer>();
	const files = new Map<string, MiDriveFile>();
	const clients: Redis[] = [];
	let root: string;
	let prefix: string;
	let savedPath: string;
	let savedBytes: Buffer;
	const drive = mock<DriveService>();
	const repository = mock<DriveFilesRepository>();

	function pod(name: string, objectStorage = true) {
		const redis = new Redis({ ...config.redis, keyPrefix: prefix });
		clients.push(redis);
		const settings = { ...config, rootDir: join(root, name) };
		const meta = mock<MiMeta>({ useObjectStorage: objectStorage, objectStorageBucket: 'drive', objectStoragePrefix: 'test' });
		const s3 = {
			getS3Client: () => ({
				async send(command: PutObjectCommand | GetObjectCommand) {
					const key = command.input.Key!;
					if (command instanceof PutObjectCommand) {
						objects.set(key, command.input.Body as Buffer);
						return {};
					}
					return { Body: { transformToByteArray: async () => objects.get(key) } };
				},
			}),
			delete: async (_meta: MiMeta, input: { Key: string }) => objects.delete(input.Key),
		} as unknown as S3Service;
		const service = new DriveUploadService(settings, meta, redis, new InternalStorageService(settings), s3);
		const entity = mock<DriveFileEntityService>();
		entity.validateFileName.mockReturnValue(true);
		entity.pack.mockImplementation(async file => ({ id: typeof file === 'string' ? file : file.id } as Awaited<ReturnType<typeof entity.pack>>));
		const roles = mock<RoleService>();
		roles.getUserPolicies.mockResolvedValue(DEFAULT_POLICIES);
		const init = new UploadInit(settings, entity, service, roles);
		const chunk = new UploadChunk(service);
		const commit = new UploadCommit(meta, repository, entity, drive, service, new IdService(settings));
		return {
			service,
			start: async (size: number) => (await init.exec({ name: 'video.mp4', size, force: true }, alice, null)).sessionId as string,
			async put(sessionId: string, index: number, bytes: Buffer, user = alice) {
				const path = join(root, name, randomUUID());
				await fs.mkdir(join(root, name), { recursive: true });
				await fs.writeFile(path, bytes);
				return await chunk.exec({ sessionId, index }, user, null, { path, name: 'blob' });
			},
			commit: (sessionId: string, user = alice) => commit.exec({ sessionId }, user, null),
		};
	}

	beforeEach(async () => {
		prefix = `upload-test:${randomUUID()}:`;
		root = await fs.mkdtemp(join(tmpdir(), 'upload-test-'));
		objects.clear();
		files.clear();
		drive.addFile.mockReset().mockImplementation(async ({ path, reservedId }) => {
			savedPath = path;
			savedBytes = await fs.readFile(path);
			const file = mock<MiDriveFile>({ id: reservedId!, userId: alice.id });
			files.set(file.id, file);
			return file;
		});
		repository.findOneBy.mockImplementation(async where => files.get((where as { id: string }).id) ?? null);
	});

	afterEach(async () => {
		const redis = clients[0];
		const keys = await redis.keys(`${prefix}*`);
		if (keys.length > 0) await redis.del(...keys.map(key => key.slice(prefix.length)));
		for (const client of clients.splice(0)) client.disconnect();
		await fs.rm(root, { recursive: true, force: true });
	});

	test('combines out-of-order parts from different pods and commits only once across retries', async () => {
		const a = pod('a');
		const b = pod('b');
		const c = pod('c');
		const first = Buffer.alloc(chunkSize, 0x31);
		const last = Buffer.from('last');
		const id = await a.start(first.length + last.length);
		expect(await b.put(id, 1, last)).toEqual({ uploaded: 1 });
		await expect(c.commit(id)).rejects.toMatchObject({ code: 'MISSING_CHUNKS' });
		expect(await a.put(id, 1, last)).toEqual({ uploaded: 1 });
		expect(await b.put(id, 0, first)).toEqual({ uploaded: 2 });
		expect(objects.size).toBe(2);
		expect([...objects.values()].every(body => !body.equals(last) && !body.equals(first))).toBe(true);
		await fs.rm(join(root, 'a'), { recursive: true });
		await fs.rm(join(root, 'b'), { recursive: true });

		const [file, retry] = await Promise.all([c.commit(id), a.commit(id)]);
		expect(retry).toEqual(file);
		expect(await b.commit(id)).toEqual(file);
		expect(drive.addFile).toHaveBeenCalledTimes(1);
		expect(savedBytes.equals(Buffer.concat([first, last]))).toBe(true);
		await expect(fs.stat(savedPath)).rejects.toMatchObject({ code: 'ENOENT' });
		await vi.waitFor(() => expect(objects.size).toBe(0));
		await expect(b.commit(id, bob)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
	});

	test('another pod can resume after the previous commit lease expires', async () => {
		const a = pod('a');
		const b = pod('b');
		const id = await a.start(3);
		await a.put(id, 0, Buffer.from('abc'));
		const stale = await a.service.lockCommit(id);
		try {
			// Podの停止で更新されなくなったロックの期限切れを再現する。
			await clients[0].pexpire(`drive:chunk-upload:commit:${id}`, 0);
			await expect(stale.renew()).rejects.toThrow('lock was lost');
			await b.commit(id);
			expect(savedBytes.toString()).toBe('abc');
			expect(drive.addFile).toHaveBeenCalledOnce();
		} finally {
			await stale.release();
		}
	});

	test('cleans up expired parts without removing active uploads', async () => {
		const a = pod('a');
		const b = pod('b');
		const expired = await a.start(3);
		const active = await b.start(3);
		await a.put(expired, 0, Buffer.from('old'));
		await b.put(active, 0, Buffer.from('new'));
		await clients[0].expire(`drive:chunk-upload:v2:${expired}`, 0);
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60 * 1000);
		await b.service.cleanExpired();
		expect(objects.size).toBe(1);
		await expect(a.commit(expired)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
		await a.commit(active);
		expect(savedBytes.toString()).toBe('new');
	});

	test('preserves the parts after transient failure and recovers a DB insert before result recording', async () => {
		const a = pod('a');
		const b = pod('b');
		const id = await a.start(3);
		await a.put(id, 0, Buffer.from('abc'));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		drive.addFile.mockRejectedValueOnce(new Error('transient error'));
		await expect(b.commit(id)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		expect(objects.size).toBe(1);
		vi.spyOn(a.service, 'finish').mockRejectedValueOnce(new Error('connection lost'));
		await expect(a.commit(id)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		const result = await b.commit(id);
		expect(result.id).toEqual([...files.keys()][0]);
		expect(drive.addFile).toHaveBeenCalledTimes(2);
		await vi.waitFor(() => expect(objects.size).toBe(0));
	});

	test('validates owner and sizes, and supports a shared internal drive', async () => {
		const a = pod('shared', false);
		const b = pod('shared', false);
		await expect(a.start(config.maxFileSize + 1)).rejects.toMatchObject({ code: 'MAX_FILE_SIZE_EXCEEDED' });
		const id = await a.start(3);
		const bytes = Buffer.from('abc');
		await expect(b.put(id, 0, bytes, bob)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
		await expect(b.commit(id, bob)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
		await expect(b.put(id, 1, bytes)).rejects.toMatchObject({ code: 'INVALID_CHUNK_INDEX' });
		await expect(b.put(id, 0, bytes.subarray(1))).rejects.toMatchObject({ code: 'INVALID_CHUNK_SIZE' });
		await b.put(id, 0, bytes);
		await a.commit(id);
		expect(savedBytes).toEqual(bytes);
		await vi.waitFor(async () => expect(await fs.readdir(join(root, 'shared', 'files'))).toEqual([]));
	});
});
