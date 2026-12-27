/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { UnrecoverableError } from 'bullmq';
import { describe, expect, test, vi } from 'vitest';
import { JsonLdForbiddenDirectiveError } from '@/core/activitypub/JsonLdService.js';
import { envOption } from '@/env.js';
import Logger from '@/logger.js';
import type { LogBackend } from '@/logging/LogBackend.js';
import { logManager } from '@/logging/logging-runtime.js';
import { PrettyConsoleBackend } from '@/logging/PrettyConsoleBackend.js';
import { StatusError } from '@/misc/status-error.js';
import { describeInboxFailure, reportInboxFailure } from '@/queue/inbox-failure.js';
import { runQueueJob } from '@/queue/queue-job-runner.js';

const uri = 'https://example.test/private?key=private';

describe('inbox failures', () => {
	test.each([
		[new StatusError(uri, 404, 'private'), { reason: 'http', status: 404 }],
		[new StatusError(uri, 700), { reason: 'http' }],
		[new UnrecoverableError(`skip: Ignored deleted actors on both ends ${uri} - 410`), { reason: 'actor_http', status: 410 }],
		[new Error(`Error in actor ${uri} - 503`), { reason: 'actor_http', status: 503 }],
		[new Error(`Error in actor ${uri} - 401 private`), { reason: 'other' }],
		[new UnrecoverableError(`skip: failed to resolve user publicKey ${uri}`), { reason: 'actor_key' }],
		[new UnrecoverableError(`skip: failed to resolve user ${uri}`), { reason: 'actor' }],
		[new UnrecoverableError(`skip: http-signature verification failed ${uri}`), { reason: 'http_signature' }],
		[new UnrecoverableError(`skip: LD-Signature user(${uri})`), { reason: 'ld_signature' }],
		[new UnrecoverableError(`skip: failed to compact activity: ${uri}`), { reason: 'jsonld' }],
		[new UnrecoverableError('skip: encountered a JSON-LD error while verifying signature: private'), { reason: 'jsonld' }],
		[new UnrecoverableError(`skip: ${new JsonLdForbiddenDirectiveError('@graph')}`), { reason: 'jsonld' }],
		[new UnrecoverableError(`skip: ${new JsonLdForbiddenDirectiveError('@included')}`), { reason: 'jsonld' }],
		[new UnrecoverableError(`skip: ${new JsonLdForbiddenDirectiveError('@reverse')}`), { reason: 'jsonld' }],
		[new UnrecoverableError(`skip: ${new JsonLdForbiddenDirectiveError('@graph')} private`), { reason: 'unrecoverable' }],
		[new UnrecoverableError(`Blocked request: ${uri}`), { reason: 'blocked' }],
		[new UnrecoverableError(uri), { reason: 'unrecoverable' }],
		[Object.assign(new Error(uri), { name: 'QueryFailedError', code: '23505' }), { reason: 'database', code: '23505' }],
		[Object.assign(new Error(uri), { name: 'FetchError', code: 'ENOTFOUND' }), { reason: 'request', code: 'ENOTFOUND' }],
		[Object.assign(new Error(uri), { name: 'TimeoutError' }), { reason: 'timeout' }],
		[Object.assign(new Error(uri), { name: 'AbortError' }), { reason: 'aborted' }],
		[Object.assign(new Error(uri), { name: 'MaxRetriesPerRequestError' }), { reason: 'redis_retries' }],
		[Object.assign(new Error(uri), { name: uri, code: 'private' }), { reason: 'other' }],
		[Object.assign(new Error(uri), { message: null }), { reason: 'other' }],
	] as const)('classifies the failure without copying request values (case %#)', (error, expected) => {
		expect(describeInboxFailure(error)).toEqual(expected);
	});

	test.each(['123', uri])('keeps only queue metadata and rethrows the same error (case %#)', async id => {
		const logger = { error: vi.fn() };
		const telemetry = { captureMessage: vi.fn(), startSpan: <T>(_name: string, fn: () => T) => fn() };
		const job = {
			id, name: uri, timestamp: Date.now() - 1000, attemptsMade: 2, opts: { attempts: 8 },
			data: { activity: { id: uri }, headers: ['private'] }, failedReason: uri,
		};
		const error = new UnrecoverableError(`skip: Ignored deleted actors on both ends ${uri} - 403`);
		await expect(runQueueJob(telemetry, 'Queue: Inbox', async () => {
			throw error;
		}, err => reportInboxFailure(logger, telemetry, job, err))).rejects.toBe(error);
		expect(logger.error).toHaveBeenCalledOnce();
		const log = logger.error.mock.calls[0][0];
		expect(log.eventName).toBe('queue.inbox.failed');
		expect(log.attributes).toEqual({
			reason: 'actor_http', status: 403, jobId: id === uri ? undefined : id,
			attemptsMade: 2, maxAttempts: 8, ageMs: expect.any(Number), unrecoverable: true,
		});
		expect(telemetry.captureMessage.mock.calls).toEqual([['Queue: Inbox: actor_http', { level: 'error', extra: log.attributes }]]);
		expect(JSON.stringify([logger.error.mock.calls, telemetry.captureMessage.mock.calls])).not.toContain('private');
	});

	test('keeps the classification in the normalized log record without request data', () => {
		const write = vi.fn<LogBackend['write']>();
		const previousQuiet = envOption.quiet;
		logManager.setBackend({ write });
		envOption.quiet = false;
		try {
			const logger = new Logger('queue').createSubLogger('inbox');
			const job = { id: '765', timestamp: Date.now(), attemptsMade: 0, opts: { attempts: 8 } };
			reportInboxFailure(logger, { captureMessage: vi.fn() }, job, new StatusError(uri, 429));
			expect(write).toHaveBeenCalledOnce();
			expect(write.mock.calls[0][0]).toMatchObject({
				eventName: 'queue.inbox.failed',
				level: 'error',
				attributes: { reason: 'http', status: 429, jobId: '765', unrecoverable: false },
			});
			expect(JSON.stringify(write.mock.calls)).not.toContain('private');
		} finally {
			logManager.setBackend(new PrettyConsoleBackend({ output: () => undefined }));
			envOption.quiet = previousQuiet;
		}
	});
});
