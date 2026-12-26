/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, test, beforeAll } from 'vitest';
import * as assert from 'node:assert';
import { api, origin, relativeFetch, signup, uploadFile } from '../utils.js';
import type { UserToken } from '../utils.js';

describe('Gallery federation', () => {
	let alice: UserToken;
	let fileId: string;

	beforeAll(async () => {
		alice = await signup({ username: 'alice' });
		const uploaded = await uploadFile(alice);
		fileId = uploaded.body!.id;
	});

	test('serves a gallery post as an ActivityPub Note', async () => {
		const res = await api('gallery/posts/create', {
			title: 'My gallery',
			description: 'description',
			fileIds: [fileId],
			isSensitive: false,
		}, alice);
		assert.strictEqual(res.status, 200);

		const ap = await relativeFetch(`gallery/posts/${res.body.id}`, {
			headers: { Accept: 'application/activity+json' },
		});
		assert.strictEqual(ap.status, 200);
		const body = await ap.json() as any;
		assert.strictEqual(body.id, `${origin}/gallery/posts/${res.body.id}`);
		assert.strictEqual(body.type, 'Note');
		assert.strictEqual(body.name, 'My gallery');
		assert.strictEqual(body._misskey_gallery, true);
		assert.strictEqual(body.attachment.length, 1);

		const activity = await relativeFetch(`gallery/posts/${res.body.id}/activity`, {
			headers: { Accept: 'application/activity+json' },
		});
		assert.strictEqual(activity.status, 200);
		const activityBody = await activity.json() as any;
		assert.strictEqual(activityBody.type, 'Create');
		assert.strictEqual(activityBody.object.id, `${origin}/gallery/posts/${res.body.id}`);
	});
});
