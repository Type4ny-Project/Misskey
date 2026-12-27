/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { type Job, UnrecoverableError } from 'bullmq';
import type { TelemetryService } from '@/core/telemetry/TelemetryService.js';
import type Logger from '@/logger.js';
import { StatusError } from '@/misc/status-error.js';

const knownCodes = new Set([
	'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
	'22001', '23502', '23503', '23505', '25P02', '57014',
]);

/** 例外の名前・メッセージ・スタックをそのままログや通知に渡さない。 */
export function describeInboxFailure(error: Error): { reason: string; status?: number; code?: string } {
	if (error instanceof StatusError) {
		const status = error.statusCode;
		return Number.isInteger(status) && status >= 100 && status <= 599 ? { reason: 'http', status } : { reason: 'http' };
	}

	// InboxProcessorService が Actor 取得の HTTP エラーを包んだもの。URL は取り出さない。
	const message = typeof error.message === 'string' ? error.message : '';
	if (message.startsWith('skip: Ignored deleted actors on both ends ') || message.startsWith('Error in actor ')) {
		const status = / - ([1-5][0-9]{2})$/.exec(message);
		if (status) return { reason: 'actor_http', status: Number(status[1]) };
	}
	if (error instanceof UnrecoverableError) {
		if (message.startsWith('skip: failed to resolve user publicKey ')) return { reason: 'actor_key' };
		if (message.startsWith('skip: failed to resolve user ')) return { reason: 'actor' };
		if (message.startsWith('skip: http-signature')) return { reason: 'http_signature' };
		if (message.startsWith('skip: LD-Signature') || message.startsWith('skip: unsupported LD-signature')) return { reason: 'ld_signature' };
		if (
			message.startsWith('skip: encountered a JSON-LD') ||
			message.startsWith('skip: failed to compact') ||
			(message.startsWith('skip: ') && message.endsWith(' is forbidden by Misskey in ActivityPub documents'))
		) return { reason: 'jsonld' };
		if (message.startsWith('Blocked request:')) return { reason: 'blocked' };
		return { reason: 'unrecoverable' };
	}

	const code = 'code' in error && typeof error.code === 'string' && knownCodes.has(error.code) ? error.code : undefined;
	switch (error.name) {
		case 'QueryFailedError': return { reason: 'database', code };
		case 'EntityNotFoundError': return { reason: 'entity_not_found' };
		case 'MaxRetriesPerRequestError': return { reason: 'redis_retries' };
		case 'AbortError': return { reason: 'aborted' };
		case 'TimeoutError': return { reason: 'timeout' };
		case 'FetchError':
		case 'ReadError':
		case 'RequestError': return { reason: 'request', code };
		default: return { reason: 'other', code };
	}
}

export function reportInboxFailure(
	logger: Pick<Logger, 'error'>,
	telemetry: Pick<TelemetryService, 'captureMessage'>,
	job: Pick<Job, 'id' | 'timestamp' | 'attemptsMade' | 'opts'>,
	error: Error,
): void {
	// BullMQ が採番した ID のみ使用。ジョブ名は Activity の URL から生成される。
	const failure = describeInboxFailure(error);
	const attributes = {
		...failure,
		jobId: job.id != null && /^\d+$/.test(job.id) ? job.id : undefined,
		attemptsMade: job.attemptsMade,
		maxAttempts: job.opts.attempts ?? 0,
		ageMs: Date.now() - job.timestamp,
		unrecoverable: error instanceof UnrecoverableError,
	};
	logger.error({ message: 'Inbox job failed', eventName: 'queue.inbox.failed', attributes });
	telemetry.captureMessage(`Queue: Inbox: ${failure.reason}`, { level: 'error', extra: attributes });
}
