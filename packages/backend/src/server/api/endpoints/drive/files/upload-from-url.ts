/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import ms from 'ms';
import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { DriveService } from '@/core/DriveService.js';
import { trackPromise } from '@/misc/promise-tracker.js';
import { ApiLoggerService } from '@/server/api/ApiLoggerService.js';

export const meta = {
	tags: ['drive'],

	limit: {
		duration: ms('1hour'),
		max: 60,
	},

	description: 'Request the server to download a new drive file from the specified URL.',

	requireCredential: true,

	prohibitMoved: true,

	kind: 'write:drive',
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		url: { type: 'string' },
		folderId: { type: 'string', format: 'misskey:id', nullable: true, default: null },
		isSensitive: { type: 'boolean', default: false },
		comment: { type: 'string', nullable: true, maxLength: 512, default: null },
		marker: { type: 'string', nullable: true, default: null },
		force: { type: 'boolean', default: false },
	},
	required: ['url'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private driveFileEntityService: DriveFileEntityService,
		private driveService: DriveService,
		private globalEventService: GlobalEventService,
		private apiLoggerService: ApiLoggerService,
	) {
		super(meta, paramDef, async (ps, user, _1, _2, _3, ip, headers) => {
			// 受付はすぐに返し、ファイルの登録から完了通知までを一つの Promise として扱う。
			const upload = this.driveService.uploadFromUrl({
				url: ps.url,
				user,
				folderId: ps.folderId,
				sensitive: ps.isSensitive,
				force: ps.force,
				comment: ps.comment,
				requestIp: ip,
				requestHeaders: headers,
			}).then(async file => {
				const packedFile = await this.driveFileEntityService.pack(file, { self: true });
				this.globalEventService.publishMainStream(user.id, 'urlUploadFinished', {
					marker: ps.marker,
					file: packedFile,
				});
			}).catch(() => {
				// 登録済みの可能性があるので再取得しない。例外には URL が含まれる場合がある。
				this.apiLoggerService.logger.warn('Failed to finish a drive upload from URL');
			});
			trackPromise(upload);
		});
	}
}
