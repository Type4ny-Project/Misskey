/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { DeleteObjectCommandInput, PutObjectCommandInput, S3Client } from '@aws-sdk/client-s3';
import type { MiMeta } from '@/models/Meta.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { resolveObjectStorage } from '@/misc/resolve-object-storage.js';
import { createClient, DeleteObjectCommand } from '@/misc/s3.js';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { bindThis } from '@/decorators.js';

export type S3UploadSource = Buffer | { path: string; size: number };

@Injectable()
export class S3Service {
	constructor(
		private httpRequestService: HttpRequestService,
		@Inject(DI.config) private config: Config,
	) {
	}

	@bindThis
	public getS3Client(meta: MiMeta): S3Client {
		return createClient(resolveObjectStorage(this.config, meta), this.httpRequestService);
	}

	@bindThis
	public async upload(meta: MiMeta, params: Omit<PutObjectCommandInput, 'Body'>, source: S3UploadSource) {
		const { upload } = await import('@/misc/s3.js');
		await upload(createClient(resolveObjectStorage(this.config, meta), this.httpRequestService), params, source);
	}

	@bindThis
	public async delete(meta: MiMeta, keyOrInput: string | DeleteObjectCommandInput) {
		const storage = resolveObjectStorage(this.config, meta);
		const input = typeof keyOrInput === 'string'
			? {
				Bucket: storage.objectStorageBucket ?? undefined,
				Key: keyOrInput,
			}
			: keyOrInput;
		return createClient(storage, this.httpRequestService).send(new DeleteObjectCommand(input));
	}
}
