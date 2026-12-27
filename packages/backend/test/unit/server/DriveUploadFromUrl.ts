/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { DriveService } from '@/core/DriveService.js';
import type { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import type { GlobalEventService } from '@/core/GlobalEventService.js';
import type Logger from '@/logger.js';
import { allSettled } from '@/misc/promise-tracker.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { MiLocalUser } from '@/models/User.js';
import type { ApiLoggerService } from '@/server/api/ApiLoggerService.js';
import UploadFromUrl from '@/server/api/endpoints/drive/files/upload-from-url.js';

function fixture() {
	const drive = mock<DriveService>();
	const files = mock<DriveFileEntityService>();
	const events = mock<GlobalEventService>();
	const warn = vi.fn();
	const logger = mock<ApiLoggerService>({ logger: mock<Logger>({ warn }) });
	const endpoint = new UploadFromUrl(files, drive, events, logger);
	const user = { id: 'local' } as MiLocalUser;
	const data = { url: 'https://example.test/private', marker: 'test-marker', force: true };
	const run = () => endpoint.exec({ ...data }, user, null);
	return { drive, files, events, warn, run };
}

describe('drive/files/upload-from-url', () => {
	test('acknowledges the request before download, then publishes the packed file once', async () => {
		const { drive, files, events, warn, run } = fixture();
		const upload = Promise.withResolvers<MiDriveFile>();
		const file = { id: 'file' } as MiDriveFile;
		const packed = { id: 'file', name: 'test.png' } as Awaited<ReturnType<DriveFileEntityService['pack']>>;
		drive.uploadFromUrl.mockReturnValue(upload.promise);
		files.pack.mockResolvedValue(packed);
		await expect(run()).resolves.toBeUndefined();
		expect(files.pack).not.toHaveBeenCalled();
		expect(events.publishMainStream).not.toHaveBeenCalled();
		upload.resolve(file);
		await allSettled();
		expect(files.pack).toHaveBeenCalledWith(file, { self: true });
		expect(events.publishMainStream.mock.calls).toEqual([['local', 'urlUploadFinished', { marker: 'test-marker', file: packed }]]);
		expect(warn).not.toHaveBeenCalled();
	});

	test.each(['download', 'pack', 'publish'])('handles %s failure without retrying or logging input', async stage => {
		const { drive, files, events, warn, run } = fixture();
		const error = new Error('private request detail');
		drive.uploadFromUrl.mockResolvedValue({ id: 'file' } as MiDriveFile);
		if (stage === 'download') drive.uploadFromUrl.mockRejectedValueOnce(error);
		if (stage === 'pack') files.pack.mockRejectedValueOnce(error);
		if (stage === 'publish') events.publishMainStream.mockImplementationOnce(() => { throw error; });
		await expect(run()).resolves.toBeUndefined();
		await allSettled();
		expect(drive.uploadFromUrl).toHaveBeenCalledOnce();
		expect(files.pack).toHaveBeenCalledTimes(stage === 'download' ? 0 : 1);
		expect(events.publishMainStream).toHaveBeenCalledTimes(stage === 'publish' ? 1 : 0);
		expect(warn.mock.calls).toEqual([['Failed to finish a drive upload from URL']]);
	});
});
