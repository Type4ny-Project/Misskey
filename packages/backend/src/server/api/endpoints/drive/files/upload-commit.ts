/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { DriveService } from '@/core/DriveService.js';
import { DriveUploadService, type UploadSession } from '@/core/DriveUploadService.js';
import { IdService } from '@/core/IdService.js';
import type { DriveFilesRepository, MiMeta } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { ApiError } from '../../../error.js';

export const meta = {
	tags: ['drive'],

	requireCredential: true,

	prohibitMoved: true,

	kind: 'write:drive',

	description: 'Commit a chunked drive file upload session.',

	res: {
		type: 'object',
		optional: false, nullable: false,
		ref: 'DriveFile',
	},

	errors: {
		sessionNotFound: {
			message: 'Upload session not found.',
			code: 'SESSION_NOT_FOUND',
			id: '4df76536-4f72-4c80-a4f8-4be45d09d5f7',
		},

		missingChunks: {
			message: 'Some chunks are missing.',
			code: 'MISSING_CHUNKS',
			id: '15c5a42d-b790-4e7c-b4b6-6a0bf8713910',
		},

		inappropriate: {
			message: 'Cannot upload the file because it has been determined that it possibly contains inappropriate content.',
			code: 'INAPPROPRIATE',
			id: 'bec5bd69-fba3-43c9-b4fb-2894b66ad5d2',
		},

		noFreeSpace: {
			message: 'Cannot upload the file because you have no free space of drive.',
			code: 'NO_FREE_SPACE',
			id: 'd08dbc37-a6a9-463a-8c47-96c32ab5f064',
		},

		maxFileSizeExceeded: {
			message: 'Cannot upload the file because it exceeds the maximum file size.',
			code: 'MAX_FILE_SIZE_EXCEEDED',
			id: 'b9d8c348-33f0-4673-b9a9-5d4da058977a',
			httpStatusCode: 413,
		},

		unallowedFileType: {
			message: 'Cannot upload the file because it is an unallowed file type.',
			code: 'UNALLOWED_FILE_TYPE',
			id: '4becd248-7f2c-48c4-a9f0-75edc4f9a1ea',
		},

		noSuchFolder: {
			message: 'No such folder.',
			code: 'NO_SUCH_FOLDER',
			id: 'b9adda75-abe9-4c6d-bf12-b5575833960d',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		sessionId: { type: 'string' },
	},
	required: ['sessionId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.meta)
		private serverSettings: MiMeta,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,

		private driveFileEntityService: DriveFileEntityService,
		private driveService: DriveService,
		private driveUploadService: DriveUploadService,
		private idService: IdService,
	) {
		super(meta, paramDef, async (ps, me, _, _1, _2, ip, headers, request) => {
			const lock = await this.driveUploadService.lockCommit(ps.sessionId);
			let session: UploadSession | null = null;
			let tempDir: string | undefined;
			try {
				session = await this.driveUploadService.getSession(ps.sessionId, me.id);
				if (session == null) {
					const fileId = await this.driveUploadService.getResult(ps.sessionId, me.id);
					if (fileId == null) throw new ApiError(meta.errors.sessionNotFound);
					return await this.driveFileEntityService.pack(fileId, { self: true });
				}

				// DB保存後、Redisへの結果記録や応答の前に切断された場合も同じファイルを返す。
				if (session.reservedId != null) {
					const existing = await this.driveFilesRepository.findOneBy({ id: session.reservedId, userId: me.id });
					if (existing != null) {
						await this.driveUploadService.finish(session, existing.id);
						return await this.driveFileEntityService.pack(existing, { self: true });
					}
				}

				tempDir = await fs.mkdtemp(join(tmpdir(), 'drive-upload-'));
				const path = join(tempDir, 'upload.bin');
				if (!await this.driveUploadService.assemble(session, path)) {
					throw new ApiError(meta.errors.missingChunks);
				}

				const reservedId = session.reservedId ?? this.idService.gen();
				await lock.renew();
				await this.driveUploadService.saveSession({ ...session, reservedId });
				if (request?.raw.aborted) throw new ApiError();

				const file = await this.driveService.addFile({
					reservedId,
					user: me,
					path,
					name: session.name,
					comment: session.comment,
					folderId: session.folderId,
					force: session.force,
					sensitive: session.isSensitive,
					requestIp: this.serverSettings.enableIpLogging ? ip : null,
					requestHeaders: this.serverSettings.enableIpLogging ? headers : null,
				});

				await lock.renew();
				await this.driveUploadService.finish(session, file.id);
				return await this.driveFileEntityService.pack(file, { self: true });
			} catch (err) {
				if (err instanceof ApiError) throw err;
				if (err instanceof Error || typeof err === 'string') {
					console.error(err);
				}
				if (err instanceof IdentifiableError) {
					if (session != null) {
						await lock.renew();
						await this.driveUploadService.finish(session);
					}
					if (err.id === '282f77bf-5816-4f72-9264-aa14d8261a21') throw new ApiError(meta.errors.inappropriate);
					if (err.id === 'c6244ed2-a39a-4e1c-bf93-f0fbd7764fa6') throw new ApiError(meta.errors.noFreeSpace);
					if (err.id === 'f9e4e5f3-4df4-40b5-b400-f236945f7073') throw new ApiError(meta.errors.maxFileSizeExceeded);
					if (err.id === 'bd71c601-f9b0-4808-9137-a330647ced9b') throw new ApiError(meta.errors.unallowedFileType);
					if (err.id === 'b9adda75-abe9-4c6d-bf12-b5575833960d') throw new ApiError(meta.errors.noSuchFolder);
				}
				throw new ApiError();
			} finally {
				if (tempDir != null) await fs.rm(tempDir, { recursive: true, force: true }).catch(console.error);
				await lock.release();
			}
		});
	}
}
