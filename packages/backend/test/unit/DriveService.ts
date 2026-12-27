/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, test, expect, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import {
	DeleteObjectCommand,
	DeleteObjectCommandOutput,
	InvalidObjectState,
	NoSuchKey,
	S3Client,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { GlobalModule } from '@/GlobalModule.js';
import { DriveService } from '@/core/DriveService.js';
import { MiDriveFile } from '@/models/DriveFile.js';
import { CoreModule } from '@/core/CoreModule.js';
import type { TestingModule } from '@nestjs/testing';

describe('DriveService', () => {
	let app: TestingModule;
	let driveService: DriveService;
	const s3Mock = mockClient(S3Client);

	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
			providers: [DriveService],
		}).compile();
		app.enableShutdownHooks();
		driveService = app.get<DriveService>(DriveService);
	});

	beforeEach(async () => {
		s3Mock.reset();
	});

	afterAll(async () => {
		await app.close();
	});

	test('inspects a linked image before removing the temporary file and skips object storage', async () => {
		const image = await readFile(new URL('../resources/192.jpg', import.meta.url));
		const dir = await mkdtemp(join(tmpdir(), 'drive-link-'));
		const config = driveService['config'];
		const previous = config.remoteLinkTempDir;
		const url = 'https://example.org/192.jpg';
		const download = vi.spyOn(driveService['downloadService'], 'downloadUrl').mockImplementation(async (_, target) => {
			if (typeof target === 'string') throw new Error('expected a download sink');
			await target((async function* () { yield image; })());
			return { filename: '192.jpg' };
		});
		const insert = vi.spyOn(driveService['driveFilesRepository'], 'insertOne').mockImplementation(async file => file as MiDriveFile);
		const upload = vi.spyOn(driveService['s3Service'], 'upload');
		const inspect = vi.spyOn(driveService['fileInfoService'], 'getFileInfo');
		try {
			config.remoteLinkTempDir = dir;
			const result = await driveService.uploadFromUrl({ url, user: null, isLink: true });
			expect(result).toMatchObject({
				isLink: true, url, name: '192.jpg', type: 'image/jpeg', size: 0,
				md5: '8c9ed0677dd2b8f9f7472c3af247e5e3', properties: { width: 192, height: 192 },
			});
			expect(insert).toHaveBeenCalledOnce();
			expect(inspect.mock.calls[0][1].imageBuffer?.equals(image)).toBe(true);
			expect(upload).not.toHaveBeenCalled();
			expect(await readdir(dir)).toEqual([]);
		} finally {
			config.remoteLinkTempDir = previous;
			inspect.mockRestore();
			upload.mockRestore();
			insert.mockRestore();
			download.mockRestore();
			await rm(dir, { recursive: true, force: true });
		}
	});

	test.each([true, false])('uses the configured temporary directory only for remote links (isLink: %s)', async isLink => {
		const root = await mkdtemp(join(tmpdir(), 'drive-link-'));
		const dir = await mkdtemp(join(root, 'fast-'));
		const config = driveService['config'];
		const previous = config.remoteLinkTempDir;
		const url = 'https://example.org/fixture.png';
		const data = Buffer.from('fixture');
		const download = vi.spyOn(driveService['downloadService'], 'downloadUrl').mockImplementation(async (_, target) => {
			if (typeof target === 'string') await writeFile(target, data);
			else await target((async function* () { yield data; })());
			return { filename: 'fixture.png' };
		});
		const add = vi.spyOn(driveService, 'addFile').mockImplementation(async args => {
			expect(args).toMatchObject({ name: 'fixture.png', comment: null, url, isLink, sensitive: true });
			expect(dirname(args.path) === dir).toBe(isLink);
			expect(args.buffered).toEqual(isLink ? data : undefined);
			expect(await readFile(args.path)).toEqual(data);
			throw new Error('file check failed');
		});
		try {
			config.remoteLinkTempDir = dir;
			vi.stubEnv('TMPDIR', root);
			await expect(driveService.uploadFromUrl({
				url, user: null, isLink, sensitive: true, comment: 'fixture.png',
			})).rejects.toThrow('file check failed');
			expect(download).toHaveBeenCalledTimes(1);
			expect(add).toHaveBeenCalledTimes(1);
			expect(await readdir(dir)).toEqual([]);
		} finally {
			config.remoteLinkTempDir = previous;
			download.mockRestore();
			add.mockRestore();
			vi.unstubAllEnvs();
			await rm(root, { recursive: true, force: true });
		}
	});

	describe('Object storage', () => {
		test('removes a successful upload and skips DB registration when a thumbnail fails', async () => {
			const meta = driveService['meta'];
			const previous = meta.useObjectStorage;
			meta.useObjectStorage = true;
			try {
				vi.spyOn(driveService, 'generateAlts').mockResolvedValue({
					webpublic: null,
					thumbnail: { data: Buffer.from('thumbnail'), ext: 'webp', type: 'image/webp' },
				});
				const upload = vi.spyOn(driveService['s3Service'], 'upload')
					.mockResolvedValueOnce(undefined)
					.mockRejectedValueOnce(new Error('thumbnail failed'));
				const remove = vi.spyOn(driveService, 'deleteObjectStorageFile').mockResolvedValue(undefined);
				const insert = vi.spyOn(driveService['driveFilesRepository'], 'insertOne');

				await expect(driveService['save'](new MiDriveFile(), 'path', 'test.png', 'image/png', 'hash', 42))
					.rejects.toThrow('thumbnail failed');
				expect(upload.mock.calls[0][2]).toEqual({ path: 'path', size: 42 });
				expect(remove).toHaveBeenCalledExactlyOnceWith(upload.mock.calls[0][1].Key);
				expect(insert).not.toHaveBeenCalled();
			} finally {
				meta.useObjectStorage = previous;
			}
		});

		test('delete a file', async () => {
			s3Mock.on(DeleteObjectCommand)
				.resolves({} as DeleteObjectCommandOutput);

			await driveService.deleteObjectStorageFile('peace of the world');
		});

		test('delete a file then unexpected error', async () => {
			s3Mock.on(DeleteObjectCommand)
				.rejects(new InvalidObjectState({ $metadata: {}, message: '' }));

			await expect(driveService.deleteObjectStorageFile('unexpected')).rejects.toThrow(Error);
		});

		test('delete a file with no valid key', async () => {
			// Some S3 implementations returns 404 Not Found on deleting with a non-existent key
			s3Mock.on(DeleteObjectCommand)
				.rejects(new NoSuchKey({ $metadata: {}, message: 'allowed error.' }));

			await driveService.deleteObjectStorageFile('lol no way');
		});
	});
});
