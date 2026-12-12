/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as fs from 'node:fs/promises';
import { Injectable } from '@nestjs/common';
import { chunkSize, DriveUploadService } from '@/core/DriveUploadService.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '../../../error.js';

export const meta = {
	tags: ['drive'],

	requireCredential: true,

	requireFile: true,

	prohibitMoved: true,

	kind: 'write:drive',

	description: 'Upload a chunk for a chunked drive file upload session.',

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			uploaded: { type: 'number' },
		},
		required: ['uploaded'],
	},

	errors: {
		sessionNotFound: {
			message: 'Upload session not found.',
			code: 'SESSION_NOT_FOUND',
			id: '4e53158b-2687-43cf-a607-f9fddeafddf9',
		},
		invalidChunkIndex: {
			message: 'Invalid chunk index.',
			code: 'INVALID_CHUNK_INDEX',
			id: 'a9d3439d-6228-4e5e-8f56-e9b50f0e0d26',
		},
		invalidChunkSize: {
			message: 'Invalid chunk size.',
			code: 'INVALID_CHUNK_SIZE',
			id: 'a67226fc-ec7d-4118-91be-a21cf7b20a45',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		sessionId: { type: 'string' },
		index: { type: 'number', minimum: 0 },
	},
	required: ['sessionId', 'index'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private driveUploadService: DriveUploadService,
	) {
		super(meta, paramDef, async (ps, me, _, file, cleanup) => {
			if (file == null) {
				throw new ApiError();
			}

			try {
				const session = await this.driveUploadService.getSession(ps.sessionId, me.id);
				if (session == null) {
					throw new ApiError(meta.errors.sessionNotFound);
				}

				if (!Number.isInteger(ps.index) || ps.index < 0 || ps.index >= Math.ceil(session.size / chunkSize)) {
					throw new ApiError(meta.errors.invalidChunkIndex);
				}

				const { size } = await fs.stat(file.path);
				const expectedChunkSize = Math.min(chunkSize, session.size - (ps.index * chunkSize));

				if (size !== expectedChunkSize) {
					throw new ApiError(meta.errors.invalidChunkSize);
				}

				const uploaded = await this.driveUploadService.saveChunk(session, ps.index, file.path);
				if (uploaded == null) throw new ApiError(meta.errors.sessionNotFound);
				return { uploaded };
			} finally {
				cleanup?.();
			}
		});
	}
}
