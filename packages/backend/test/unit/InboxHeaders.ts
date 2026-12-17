/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test } from 'vitest';
import { QueueService } from '@/core/QueueService.js';
import type { InboxJobData } from '@/queue/types.js';

test('Inbox preserves duplicate headers and redacts credentials from job details and search', async () => {
	const queue: QueueService = Object.assign(Object.create(QueueService.prototype), {
		config: {},
		inboxQueue: {
			add: (name: string, data: InboxJobData) => ({ id: '1', name, data }),
			getJob: () => job,
			getJobs: () => [job],
		},
	});
	const actor = 'https://example.org/users/alice';
	const keyId = `${actor}#main-key`;
	const algorithm = 'rsa-sha256';
	const signingString = 'host: example.net\ncookie: session=private-value';
	const job = await queue.inbox({ type: 'Follow', actor, object: 'https://example.net/users/bob' }, {
		scheme: 'Signature',
		keyId,
		algorithm,
		params: { keyId, algorithm, headers: ['host', 'cookie'], signature: 'abc' },
		signingString,
	}, [
		'Host', 'example.net',
		'X-Test', 'first',
		'x-test', 'second',
		'Cookie', 'session=private-value',
		'AUTHORIZATION', 'Bearer private-value',
		'X-API-Key', 'private-value',
	]);

	expect(job.data.headers).toEqual([
		'Host: example.net',
		'X-Test: first',
		'x-test: second',
		'Cookie: (redacted)',
		'AUTHORIZATION: (redacted)',
		'X-API-Key: (redacted)',
	]);
	const detail = await queue.queueGetJob('inbox', '1');
	expect(detail.data).toMatchObject({
		headers: job.data.headers,
		signature: { signingString: 'host: example.net\ncookie: (redacted)' },
	});
	expect(await queue.queueGetJobs('inbox', ['completed'], 'private-value')).toHaveLength(0);
	expect(await queue.queueGetJobs('inbox', ['completed'], 'second')).toHaveLength(1);
	expect(job.data.signature.signingString).toBe(signingString);
});
