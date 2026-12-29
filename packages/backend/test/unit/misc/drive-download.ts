/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { Agent, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DownloadService } from '@/core/DownloadService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { createDriveDownload } from '@/misc/drive-download.js';
import type { Config } from '@/config.js';
import type { AddressInfo } from 'node:net';

const limit = 4 * 1024 * 1024;
let root: string;
let fast: string;

beforeEach(async () => {
	root = await mkdtemp(join(await realpath(tmpdir()), 'drive-download-'));
	fast = join(root, 'fast');
	await mkdir(fast);
	vi.stubEnv('TMPDIR', root);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

async function receive(chunks: Buffer[], dir = fast) {
	const download = await createDriveDownload(dir);
	try {
		if (typeof download.target !== 'function') throw new Error('expected a download sink');
		await download.target((async function* () { yield* chunks; })());
		const saved = await readFile(download.path);
		expect(saved.equals(Buffer.concat(chunks))).toBe(true);
		if (dirname(download.path) === fast) {
			expect(download.buffered?.equals(saved)).toBe(true);
		} else {
			expect(download.buffered).toBeUndefined();
		}
		expect((await stat(download.path)).mode & 0o777).toBe(0o600);
		return dirname(download.path);
	} finally {
		await download.cleanup();
		expect(download.buffered).toBeUndefined();
		expect(await readdir(fast)).toEqual([]);
		expect(await readdir(root)).toEqual(['fast']);
	}
}

describe('temporary files for linked media', () => {
	test('uses the configured directory up to the exact byte limit', async () => {
		expect(await receive([])).toBe(fast);
		expect(await receive([Buffer.alloc(limit - 1, 1), Buffer.of(2)])).toBe(fast);
	});

	test('writes the prefix, the crossing chunk and the rest to regular storage exactly once', async () => {
		expect(await receive([Buffer.alloc(limit, 1), Buffer.of(2)])).toBe(root);
		expect(await receive([Buffer.of(1), Buffer.alloc(limit, 2), Buffer.of(3), Buffer.of(4)])).toBe(root);
		expect(await receive([Buffer.alloc(limit + 1, 5)])).toBe(root);
	});

	test('bounds the number of buffered fragments', async () => {
		const chunks = Array.from({ length: 256 }, (_, i) => Buffer.of(i));
		expect(await receive(chunks)).toBe(fast);
		expect(await receive([...chunks, Buffer.of(9)])).toBe(root);
	});

	test('falls back for an unavailable directory', async () => {
		expect(await receive([Buffer.of(1), Buffer.of(2)], join(root, 'missing'))).toBe(root);
	});

	test('keeps the received bytes when the source reuses a slice of a larger buffer', async () => {
		const download = await createDriveDownload(fast);
		try {
			if (typeof download.target !== 'function') throw new Error('expected a download sink');
			await download.target((async function* () {
				const chunk = Buffer.alloc(limit + 1).subarray(0, 1);
				yield chunk.fill(1);
				yield chunk.fill(2);
			})());
			expect(await readFile(download.path)).toEqual(Buffer.of(1, 2));
			expect(download.buffered).toEqual(Buffer.of(1, 2));
		} finally {
			await download.cleanup();
		}
	});

	test('closes the source if regular storage cannot accept a large response', async () => {
		const download = await createDriveDownload(fast);
		const closed = vi.fn();
		vi.stubEnv('TMPDIR', join(root, 'missing'));
		try {
			if (typeof download.target !== 'function') throw new Error('expected a download sink');
			await expect(download.target((async function* () {
				try {
					yield Buffer.alloc(limit + 1);
					yield Buffer.of(1);
				} finally {
					closed();
				}
			})())).rejects.toMatchObject({ code: 'ENOENT' });
			expect(closed).toHaveBeenCalledOnce();
			expect(() => download.path).toThrow();
		} finally {
			await download.cleanup();
		}
	});

	test('releases both the file and the slot after an interruption during spill', async () => {
		const download = await createDriveDownload(fast);
		try {
			if (typeof download.target !== 'function') throw new Error('expected a download sink');
			await expect(download.target((async function* () {
				yield Buffer.alloc(limit + 1);
				throw new Error('interrupted');
			})())).rejects.toThrow('interrupted');
			expect(() => download.path).toThrow();
		} finally {
			await download.cleanup();
		}
		expect(await readdir(root)).toEqual(['fast']);
	});

	test('keeps two slots until cleanup, never queues the next caller, and skips opt-out paths', async () => {
		const first = await createDriveDownload(fast);
		const second = await createDriveDownload(fast);
		const third = await createDriveDownload(fast);
		const disabled = await createDriveDownload();
		const relative = await createDriveDownload('relative');
		try {
			expect(typeof first.target).toBe('function');
			expect(typeof second.target).toBe('function');
			for (const file of [third, disabled, relative]) {
				expect(file.target).toBe(file.path);
				expect(file.buffered).toBeUndefined();
				expect(dirname(file.path)).toBe(root);
			}
		} finally {
			await Promise.all([first, second, third, disabled, relative].map(file => file.cleanup()));
		}
	});

	test('returns a slot exactly once even if removing the file fails', async () => {
		const download = await createDriveDownload(fast);
		if (typeof download.target !== 'function') throw new Error('expected a download sink');
		await download.target((async function* () { yield Buffer.of(1); })());
		await rm(download.path);
		await expect(download.cleanup()).rejects.toMatchObject({ code: 'ENOENT' });
		expect(download.buffered).toBeUndefined();
		await download.cleanup();
		const next = await Promise.all(Array.from({ length: 3 }, () => createDriveDownload(fast)));
		try {
			expect(next.map(file => typeof file.target)).toEqual(['function', 'function', 'string']);
		} finally {
			await Promise.all(next.map(file => file.cleanup()));
		}
	});
});

describe('HTTP download to a temporary drive file', () => {
	const config = { userAgent: 'Misskey test', maxFileSize: limit + 1 } as Config;
	const http = new HttpRequestService(config);
	const service = new DownloadService(config, http, new LoggerService());
	let url: string;
	let requests: number;
	const server = createServer((req, res) => {
		requests++;
		if (req.url === '/not-found') {
			res.writeHead(404).end();
		} else if (req.url === '/compressed' || req.url === '/compressed-oversized') {
			res.writeHead(200, { 'Content-Encoding': 'gzip' });
			res.end(gzipSync(Buffer.alloc(limit + (req.url === '/compressed' ? 1 : 2), 7)));
		} else if (req.url === '/incomplete') {
			res.writeHead(200, { 'Content-Length': '100', 'Connection': 'close' });
			res.end('short');
		} else if (req.url === '/oversized') {
			res.end(Buffer.alloc(limit + 2));
		} else if (req.url === '/chunked-oversized') {
			res.write(Buffer.alloc(limit));
			res.end(Buffer.of(1, 2));
		} else {
			res.writeHead(200, { 'Content-Disposition': 'attachment; filename="image.png"' });
			res.write('abc');
			res.end('def');
		}
	});

	beforeEach(async () => {
		requests = 0;
		vi.spyOn(http, 'getAgentForHttp').mockReturnValue(new Agent({ keepAlive: false }));
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		const closed = once(server, 'close');
		server.close();
		server.closeAllConnections();
		await closed;
	});

	test.each([true, false])('preserves the filename and body with no Content-Length (available: %s)', async available => {
		const download = await createDriveDownload(available ? fast : join(root, 'missing'));
		try {
			expect(await service.downloadUrl(url + '/file', download.target)).toEqual({ filename: 'image.png' });
			expect(dirname(download.path)).toBe(available ? fast : root);
			expect(await readFile(download.path, 'utf8')).toBe('abcdef');
			expect(requests).toBe(1);
		} finally {
			await download.cleanup();
		}
	});

	test('uses the expanded size to select regular storage', async () => {
		const download = await createDriveDownload(fast);
		try {
			await service.downloadUrl(url + '/compressed', download.target);
			expect(dirname(download.path)).toBe(root);
			expect((await readFile(download.path)).equals(Buffer.alloc(limit + 1, 7))).toBe(true);
			expect(requests).toBe(1);
		} finally {
			await download.cleanup();
		}
	});

	test.each(['oversized', 'chunked-oversized', 'compressed-oversized', 'incomplete', 'not-found'])('rejects %s without leaving a file or retrying', async request => {
		const download = await createDriveDownload(fast);
		try {
			const result = service.downloadUrl(`${url}/${request}`, download.target);
			if (request === 'not-found') await expect(result).rejects.toMatchObject({ statusCode: 404 });
			else await expect(result).rejects.toThrow();
		} finally {
			await download.cleanup();
		}
		expect(requests).toBe(1);
		expect(await readdir(fast)).toEqual([]);
		expect(await readdir(root)).toEqual(['fast']);
	});
});
