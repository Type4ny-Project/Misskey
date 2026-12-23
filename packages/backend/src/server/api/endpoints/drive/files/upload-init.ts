/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import ms from 'ms';
import type { Config } from '@/config.js';
import { DB_MAX_IMAGE_COMMENT_LENGTH } from '@/const.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { chunkSize, DriveUploadService } from '@/core/DriveUploadService.js';
import { RoleService } from '@/core/RoleService.js';
import { DI } from '@/di-symbols.js';
import { ApiError } from '../../../error.js';

export const meta = {
	tags: ['drive'],

	requireCredential: true,

	prohibitMoved: true,

	kind: 'write:drive',

	limit: {
		duration: ms('1hour'),
		max: 120,
	},

	description: 'Initialize a chunked drive file upload session.',

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			sessionId: { type: 'string' },
			chunkSize: { type: 'number' },
		},
		required: ['sessionId', 'chunkSize'],
	},

	errors: {
		invalidFileName: {
			message: 'Invalid file name.',
			code: 'INVALID_FILE_NAME',
			id: '7f458555-7f3d-4a53-8e3f-76c8876e0f8f',
		},
		maxFileSizeExceeded: {
			message: 'Cannot upload the file because it exceeds the maximum file size.',
			code: 'MAX_FILE_SIZE_EXCEEDED',
			id: 'b9d8c348-33f0-4673-b9a9-5d4da058977a',
			httpStatusCode: 413,
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		name: { type: 'string' },
		size: { type: 'integer', minimum: 0 },
		folderId: { type: 'string', format: 'misskey:id', nullable: true, default: null },
		comment: { type: 'string', nullable: true, maxLength: DB_MAX_IMAGE_COMMENT_LENGTH, default: null },
		isSensitive: { type: 'boolean', default: false },
		force: { type: 'boolean', default: false },
	},
	required: ['name', 'size'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.config)
		private config: Config,

		private driveFileEntityService: DriveFileEntityService,
		private driveUploadService: DriveUploadService,
		private roleService: RoleService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const name = ps.name.trim();
			if (name.length === 0 || name === 'blob' || !this.driveFileEntityService.validateFileName(name)) {
				throw new ApiError(meta.errors.invalidFileName);
			}

			const policies = await this.roleService.getUserPolicies(me.id);
			if (ps.size > this.config.maxFileSize || (ps.size > policies.maxFileSizeMb * 1024 * 1024 && !await this.roleService.isModerator(me))) {
				throw new ApiError(meta.errors.maxFileSizeExceeded);
			}

			const sessionId = await this.driveUploadService.start({
				userId: me.id,
				name,
				size: ps.size,
				folderId: ps.folderId,
				isSensitive: ps.isSensitive,
				comment: ps.comment,
				force: ps.force,
			});
			return { sessionId, chunkSize };
		});
	}
}
