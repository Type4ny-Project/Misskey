/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { eventParticipationStatuses, eventReminders } from '@/types.js';

export const packedEventSchema = {
	type: 'object',
	properties: {
		id: {
			type: 'string',
			optional: false, nullable: false,
			format: 'id',
			example: 'xxxxxxxxxx',
		},
		uri: {
			type: 'string',
			optional: false, nullable: true,
		},
		title: {
			type: 'string',
			optional: false, nullable: false,
		},
		startAt: {
			type: 'string',
			optional: false, nullable: false,
			format: 'date-time',
		},
		endAt: {
			type: 'string',
			optional: false, nullable: true,
			format: 'date-time',
		},
		isAllDay: {
			type: 'boolean',
			optional: false, nullable: false,
		},
		isOnline: {
			type: 'boolean',
			optional: false, nullable: false,
		},
		place: {
			type: 'string',
			optional: false, nullable: true,
		},
		description: {
			type: 'string',
			optional: false, nullable: true,
		},
		url: {
			type: 'string',
			optional: false, nullable: true,
		},
		color: {
			type: 'string',
			optional: false, nullable: true,
		},
		tags: {
			type: 'array',
			optional: false, nullable: false,
			items: {
				type: 'string',
			},
		},
		imageId: {
			type: 'string',
			optional: false, nullable: true,
			format: 'id',
		},
		imageUrl: {
			type: 'string',
			optional: false, nullable: true,
			format: 'url',
		},
		capacity: {
			type: 'integer',
			optional: false, nullable: true,
		},
		isCancelled: {
			type: 'boolean',
			optional: false, nullable: false,
		},
		isListed: {
			type: 'boolean',
			optional: false, nullable: false,
		},
		localOnly: {
			type: 'boolean',
			optional: false, nullable: false,
		},
		createdById: {
			type: 'string',
			optional: false, nullable: false,
			format: 'id',
		},
		createdBy: {
			type: 'object',
			ref: 'UserLite',
			optional: false, nullable: false,
		},
		status: {
			type: 'string',
			optional: false, nullable: false,
			enum: ['pending', 'approved', 'rejected'],
		},
		approvedById: {
			type: 'string',
			optional: false, nullable: true,
			format: 'id',
		},
		approvedBy: {
			type: 'object',
			ref: 'UserLite',
			optional: false, nullable: true,
		},
		channelId: {
			type: 'string',
			optional: false, nullable: true,
			format: 'id',
		},
		channel: {
			type: 'object',
			optional: false, nullable: true,
			properties: {
				id: {
					type: 'string',
					optional: false, nullable: false,
					format: 'id',
				},
				name: {
					type: 'string',
					optional: false, nullable: false,
				},
				color: {
					type: 'string',
					optional: false, nullable: false,
				},
			},
		},
		goingCount: {
			type: 'integer',
			optional: false, nullable: false,
		},
		interestedCount: {
			type: 'integer',
			optional: false, nullable: false,
		},
		participants: {
			type: 'array',
			description: 'The first few users who are going.',
			optional: false, nullable: false,
			items: {
				type: 'object',
				ref: 'UserLite',
				optional: false, nullable: false,
			},
		},
		myParticipation: {
			type: 'object',
			optional: false, nullable: true,
			properties: {
				status: {
					type: 'string',
					optional: false, nullable: false,
					enum: eventParticipationStatuses,
				},
				reminder: {
					type: 'string',
					optional: false, nullable: false,
					enum: eventReminders,
				},
			},
		},
		createdAt: {
			type: 'string',
			optional: false, nullable: false,
			format: 'date-time',
		},
		updatedAt: {
			type: 'string',
			optional: false, nullable: false,
			format: 'date-time',
		},
	},
} as const;
