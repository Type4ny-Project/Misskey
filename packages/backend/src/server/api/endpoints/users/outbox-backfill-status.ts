/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApNoteService } from '@/core/activitypub/models/ApNoteService.js';

export const meta = {
	tags: ['users'],

	requireCredential: true,
	kind: 'read:account',

	description: 'Show whether the server is fetching past public notes of the specified remote user.',

	limit: {
		duration: 1000 * 60,
		max: 60,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			status: {
				type: 'string',
				optional: false, nullable: true,
				enum: ['running', 'done', 'failed'],
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		userId: { type: 'string', format: 'misskey:id' },
	},
	required: ['userId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private apNoteService: ApNoteService,
	) {
		super(meta, paramDef, async (ps) => {
			return {
				status: await this.apNoteService.getOutboxBackfillStatus(ps.userId),
			};
		});
	}
}
