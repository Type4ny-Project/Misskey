/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { uploadFile, UploadAbortedError } from '@/utility/drive.js';

const events = vi.hoisted(() => ({ alert: vi.fn(), emit: vi.fn() }));
vi.mock('@/os.js', () => ({ alert: events.alert }));
vi.mock('@/events.js', () => ({ globalEvents: { emit: events.emit } }));
vi.mock('@/i.js', () => ({ $i: { token: 'token', policies: { maxFileSizeMb: 30 } } }));
vi.mock('@/instance.js', () => ({ instance: { maxFileSize: 30 * 1024 * 1024 } }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/stream.js', () => ({ useStream: vi.fn() }));
vi.mock('@/utility/media-proxy.js', () => ({ getProxiedImageUrl: vi.fn() }));

const requests: UploadRequest[] = [];
const file = new Blob([new Uint8Array(20 * 1024 * 1024 + 1)]);

class UploadRequest {
	public url = '';
	public body: FormData | string = '';
	public status = 0;
	public responseText = '';
	public upload = { onprogress: (_event: { loaded: number; lengthComputable: boolean }) => {} };
	public onload = vi.fn<() => void>();
	public onabort = vi.fn<() => void>();
	public ontimeout = vi.fn<() => void>();
	public abort = vi.fn(() => this.onabort());

	public open(_method: string, url: string) {
		this.url = url;
	}

	public setRequestHeader() {}

	public send(body: FormData | string) {
		this.body = body;
		requests.push(this);
	}

	public respond(status: number, body: object = {}) {
		this.status = status;
		this.responseText = JSON.stringify(body);
		this.onload();
	}
}

function chunks(index: number) {
	return requests.filter(request => request.body instanceof FormData && request.body.get('index') === String(index));
}

function commits() {
	return requests.filter(request => request.url.endsWith('/upload-commit'));
}

async function start() {
	expect(requests[0].url).toMatch(/\/upload-init$/);
	requests[0].respond(200, { sessionId: 'session', chunkSize: 5 * 1024 * 1024 });
	await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	requests.length = 0;
	vi.stubGlobal('XMLHttpRequest', UploadRequest);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

test('waits for the retried chunk, then retries only the same commit after a lost response', async () => {
	const progress: number[] = [];
	const { filePromise } = uploadFile(file, { onProgress: ({ loaded }) => progress.push(loaded) });
	await start();
	chunks(0)[0].upload.onprogress({ loaded: 100, lengthComputable: true });
	chunks(0)[0].respond(503);
	for (let index = 1; index <= 4; index++) {
		chunks(index)[0].respond(200, { uploaded: index });
		await vi.advanceTimersByTimeAsync(0);
	}
	expect(commits()).toHaveLength(0);
	await vi.advanceTimersByTimeAsync(1000);
	chunks(0)[1].upload.onprogress({ loaded: 10, lengthComputable: true });
	chunks(0)[1].respond(200, { uploaded: 5 });
	await vi.advanceTimersByTimeAsync(0);
	expect(commits()).toHaveLength(1);
	commits()[0].ontimeout();
	await vi.advanceTimersByTimeAsync(1000);
	expect(commits()).toHaveLength(2);
	expect(commits()[1].body).toBe(commits()[0].body);
	expect(progress.at(-1)).toBeLessThan(file.size);
	expect(events.emit).not.toHaveBeenCalled();
	commits()[1].respond(200, { id: 'drive-file' });
	await expect(filePromise).resolves.toEqual({ id: 'drive-file' });
	expect(progress).toEqual([...progress].sort((a, b) => a - b));
	expect(progress.at(-1)).toBe(file.size);
	expect(events.emit).toHaveBeenCalledExactlyOnceWith('driveFileCreated', { id: 'drive-file' });
	expect(events.alert).not.toHaveBeenCalled();
});

test('commits when another response confirms all chunks despite a lost acknowledgement', async () => {
	const { filePromise } = uploadFile(file);
	await start();
	chunks(0)[0].ontimeout();
	for (let index = 1; index <= 4; index++) {
		chunks(index)[0].respond(200, { uploaded: index + 1 });
		await vi.advanceTimersByTimeAsync(0);
	}
	expect(commits()).toHaveLength(1);
	commits()[0].respond(200, { id: 'saved' });
	await expect(filePromise).resolves.toEqual({ id: 'saved' });
	await vi.runAllTimersAsync();
	expect(chunks(0)).toHaveLength(1);
	expect(events.alert).not.toHaveBeenCalled();
});

test('stops all parallel transfers when a chunk exhausts its retries', async () => {
	const { filePromise } = uploadFile(file);
	const failure = expect(filePromise).rejects.toBeUndefined();
	await start();
	for (const [attempt, delay] of [1000, 2000, 4000, 0].entries()) {
		chunks(0)[attempt].respond(502);
		await vi.advanceTimersByTimeAsync(delay);
	}
	await failure;
	expect(chunks(1)[0].abort).toHaveBeenCalledOnce();
	expect(chunks(2)[0].abort).toHaveBeenCalledOnce();
	expect(chunks(3)).toHaveLength(0);
	expect(commits()).toHaveLength(0);
	expect(events.alert).toHaveBeenCalledOnce();
});

test('a permanent failure cancels other pending retries', async () => {
	const { filePromise } = uploadFile(file);
	await start();
	chunks(0)[0].respond(429);
	chunks(1)[0].respond(400);
	await expect(filePromise).rejects.toBeUndefined();
	await vi.runAllTimersAsync();
	expect(chunks(0)).toHaveLength(1);
	expect(chunks(2)[0].abort).toHaveBeenCalledOnce();
	expect(commits()).toHaveLength(0);
});

test('user cancellation stops transfers and backoff without showing a failure', async () => {
	const { filePromise, abort } = uploadFile(file);
	await start();
	chunks(0)[0].respond(500);
	await vi.advanceTimersByTimeAsync(0);
	abort();
	await expect(filePromise).rejects.toBeInstanceOf(UploadAbortedError);
	await vi.runAllTimersAsync();
	expect(chunks(0)).toHaveLength(1);
	expect(chunks(1)[0].abort).toHaveBeenCalledOnce();
	expect(commits()).toHaveLength(0);
	expect(events.alert).not.toHaveBeenCalled();
});
