/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { Socket } from 'node:net';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { DEFAULT_POLICIES } from '@/core/RoleService.js';
import { TimelineReadError } from '@/core/FanoutTimelineService.js';
import SendPoints, { meta as sendPointsMeta, paramDef as sendPointsParams } from '@/server/api/endpoints/point/send.js';
import { ApiCallService } from '@/server/api/ApiCallService.js';
import { AuthenticationError } from '@/server/api/AuthenticateService.js';
import { allSettled } from '@/misc/promise-tracker.js';
import * as temp from '@/misc/create-temp.js';
import Logger from '@/logger.js';
import { envOption } from '@/env.js';
import { logManager } from '@/logging/logging-runtime.js';
import { PrettyConsoleBackend } from '@/logging/PrettyConsoleBackend.js';
import type { LogBackend } from '@/logging/LogBackend.js';
import type { LogRecord } from '@/logging/types.js';
import type { MiLocalUser } from '@/models/User.js';

/** API失敗ログを確認するための最小Fastify応答を作成します。 */
function createReply() {
	return {
		code: vi.fn(),
		header: vi.fn(),
		send: vi.fn(),
	};
}

/** APIサービスの依存関係を最小限の仮実装へ差し替えます。 */
function createService(config = {}) {
	const authenticateService = {
		authenticate: vi.fn().mockResolvedValue([null, null]),
	};
	const telemetryService = {
		startSpan: vi.fn((_name: string, callback: () => unknown) => callback()),
		captureMessage: vi.fn(),
	};
	const limit = vi.fn().mockResolvedValue(null);
	const apiLoggerService = { logger: new Logger('api') };
	const rateLimiter = { limit };

	const roleService = { getUserRoles: vi.fn().mockResolvedValue([]), getUserPolicies: vi.fn().mockResolvedValue({ ...DEFAULT_POLICIES }) };
	const service = new ApiCallService(
		{} as never,
		config as never,
		{} as never,
		authenticateService as never,
		rateLimiter as never,
		roleService as never,
		apiLoggerService as never,
		telemetryService as never,
	);
	return { service, telemetryService, authenticateService, roleService, rateLimiter, authenticate: authenticateService.authenticate, limit };
}

test('returns a temporary failure for incomplete timeline reads', async () => {
	const { service, telemetryService } = createService();
	const reply = createReply();
	const request = { method: 'POST', headers: {}, body: {}, ip: '192.0.2.1' };
	const exec = vi.fn().mockRejectedValue(new TimelineReadError());
	try {
		await service.handleRequest({ name: 'notes/local-timeline', meta: {}, params: {}, exec } as never, request as never, reply as never);
		expect(reply.code).toHaveBeenCalledWith(503);
		expect(reply.send).toHaveBeenCalledWith({ error: expect.objectContaining({ code: 'TIMELINE_UNAVAILABLE', kind: 'server' }) });
		expect(telemetryService.captureMessage).not.toHaveBeenCalled();
	} finally {
		service.dispose();
	}
});

describe('Guest timeline pagination', () => {
	const config = { enableIpRateLimit: true, guestTimelinePagesPerMinute: 3 };

	async function call(service: ApiCallService, name: string, body: Record<string, unknown>, ip = '192.0.2.1') {
		const reply = createReply();
		const exec = vi.fn().mockResolvedValue([]);
		const request = { method: 'POST', headers: {}, body, ip };
		await service.handleRequest({ name, meta: {}, params: {}, exec } as never, request as never, reply as never);
		return { reply, exec };
	}

	test('shares a per-IP budget across timelines and rejects before executing the endpoint', async () => {
		const { service, rateLimiter } = createService(config);
		try {
			await call(service, 'notes/global-timeline', { untilId: 'cursor' });
			rateLimiter.limit.mockResolvedValueOnce({ info: { resetMs: Date.now() + 30_000 } });
			const { reply, exec } = await call(service, 'notes/local-timeline', { untilDate: 123 });
			expect(exec).not.toHaveBeenCalled();
			expect(reply.code).toHaveBeenCalledWith(429);
			expect(reply.header).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^\d+$/));
			expect(rateLimiter.limit.mock.calls[0]).toEqual([{ key: 'guest-timeline-pages', duration: 60_000, max: 3 }, expect.any(String), 1]);
			expect(rateLimiter.limit.mock.calls[1]).toEqual(rateLimiter.limit.mock.calls[0]);
			await call(service, 'notes/local-timeline', { untilId: 'cursor' }, '192.0.2.2');
			expect(rateLimiter.limit.mock.calls[2][1]).not.toBe(rateLimiter.limit.mock.calls[0][1]);
		} finally {
			service.dispose();
		}
	});

	test('leaves initial loads, newer pages, other endpoints and signed-in users alone', async () => {
		const { service, rateLimiter, authenticateService } = createService(config);
		try {
			await call(service, 'notes/global-timeline', { limit: 100 });
			await call(service, 'notes/local-timeline', { sinceId: 'cursor' });
			await call(service, 'notes/global-timeline', { sinceDate: 123 });
			await call(service, 'users/notes', { untilId: 'cursor' });
			authenticateService.authenticate.mockResolvedValueOnce([{ id: 'user' }, null]);
			const { exec } = await call(service, 'notes/global-timeline', { untilId: 'cursor' });
			expect(exec).toHaveBeenCalledOnce();
			expect(rateLimiter.limit).not.toHaveBeenCalled();
		} finally {
			service.dispose();
		}
	});

	test.each([{ ...config, enableIpRateLimit: false }, { ...config, guestTimelinePagesPerMinute: 0 }])('respects disabled limits: %j', async settings => {
		const { service, rateLimiter } = createService(settings);
		try {
			const { exec } = await call(service, 'notes/local-timeline', { untilId: 'cursor' });
			expect(exec).toHaveBeenCalledOnce();
			expect(rateLimiter.limit).not.toHaveBeenCalled();
		} finally {
			service.dispose();
		}
	});
});

describe('ApiCallService structured error logging', () => {
	test.each(['notes/search', 'notes/search-by-tag'])('correlates a disconnected %s with its failure without retaining the input or socket listeners', async name => {
		const write = vi.fn<LogBackend['write']>();
		logManager.setBackend({ write });
		const previousQuiet = envOption.quiet;
		envOption.quiet = false;
		const { service } = createService();
		const socket = new Socket();
		try {
			const request = { method: 'POST', body: { query: 'private input' }, headers: {}, socket, ip: '127.0.0.1' };
			const exec = vi.fn().mockResolvedValueOnce([]).mockImplementationOnce(async () => {
				socket.emit('close', false);
				throw new Error('private exception');
			});
			const endpoint = { name, meta: {}, params: {}, exec };
			const call = () => service.handleRequest(endpoint as never, request as never, createReply() as never);
			const listeners = socket.listenerCount('close');
			await call();
			expect(socket.listenerCount('close')).toBe(listeners);
			expect(write).not.toHaveBeenCalled();
			await call();
			expect(socket.listenerCount('close')).toBe(listeners);
			const records = write.mock.calls.map(([record]) => record as LogRecord);
			const failure = records.find(record => record.eventName === 'api.endpoint.failed');
			const disconnected = records.find(record => record.eventName === 'api.search.disconnected');
			expect(failure?.attributes?.['error.id']).toEqual(expect.any(String));
			expect(disconnected?.attributes?.['request.id']).toEqual(failure?.attributes?.['error.id']);
			expect(disconnected?.attributes?.['api.endpoint']).toBe(name);
			expect(disconnected?.attributes?.['api.after_disconnect_ms']).toEqual(expect.any(Number));
			expect(JSON.stringify(records)).not.toContain('private');
		} finally {
			socket.destroy();
			service.dispose();
			envOption.quiet = previousQuiet;
			logManager.setBackend(new PrettyConsoleBackend({ output: () => undefined }));
		}
	});

	test.each([
		'notes/search', 'notes/search-by-tag', 'users/search', 'users/search-by-username-and-host',
		'channels/search', 'hashtags/search', 'flash/search', 'chat/messages/search',
	])('omits search parameters on %s errors', async name => {
		const write = vi.fn<LogBackend['write']>();
		logManager.setBackend({ write });
		const previousQuiet = envOption.quiet;
		envOption.quiet = false;
		const { service, telemetryService } = createService();
		try {
			const timeout = 'canceling statement due to statement timeout';
			const failure = new Error(name === 'notes/search' ? timeout : 'bad syntax: private search', { cause: new Error('private cause') });
			failure.name = 'private name';
			const endpoint = { name, meta: {}, params: {}, exec: vi.fn().mockRejectedValue(failure) };
			const request = { method: 'POST', body: { query: 'private search', tag: 'private tag' }, query: {}, headers: {}, ip: '127.0.0.1' };
			const reply = createReply();
			await service.handleRequest(endpoint as never, request as never, reply as never);
			const record = write.mock.calls[0][0] as LogRecord;
			expect(record.attributes?.['api.endpoint']).toBe(name);
			expect(record.attributes?.['error.id']).toEqual(expect.any(String));
			expect(record.attributes).not.toHaveProperty('api.params');
			expect(record.error?.message).toBe(name === 'notes/search' ? timeout : 'Search request failed.');
			expect(JSON.stringify([record, telemetryService.captureMessage.mock.calls, reply.send.mock.calls])).not.toContain('private');
		} finally {
			service.dispose();
			envOption.quiet = previousQuiet;
			logManager.setBackend(new PrettyConsoleBackend({ output: () => undefined }));
		}
	});

	test('passes the Fastify request to endpoint executors', async () => {
		const { service } = createService();
		try {
			const reply = createReply();
			const endpoint = {
				name: 'drive/files/upload-commit',
				meta: {},
				params: {},
				exec: vi.fn().mockResolvedValue({}),
			};
			const request = {
				method: 'POST',
				body: {},
				query: {},
				headers: {},
				ip: '127.0.0.1',
				raw: {},
			};

			await service.handleRequest(endpoint as never, request as never, reply as never);

			expect(endpoint.exec).toHaveBeenCalledWith({}, null, null, null, '127.0.0.1', {}, request);
		} finally {
			service.dispose();
		}
	});

	test('redacts API credentials and serializes the endpoint error', async () => {
		const write = vi.fn<LogBackend['write']>();
		logManager.setBackend({ write });
		const previousQuiet = envOption.quiet;
		envOption.quiet = false;
		const { service, telemetryService } = createService();
		try {
			const reply = createReply();
			const endpoint = {
				name: 'notes/show',
				meta: {},
				params: {},
				exec: vi.fn().mockRejectedValue(new TypeError('broken endpoint')),
			};
			const request = {
				method: 'POST',
				body: {
					i: 'native-token',
					password: 'password',
					options: { visible: true },
				},
				query: {},
				headers: {},
				ip: '127.0.0.1',
			};

			await service.handleRequest(endpoint as never, request as never, reply as never);

			const record = write.mock.calls[0][0] as LogRecord;
			expect(record).toMatchObject({
				eventName: 'api.endpoint.failed',
				attributes: {
					'api.endpoint': 'notes/show',
					'api.params': {
						i: '[REDACTED]',
						password: '[REDACTED]',
						options: { visible: true },
					},
				},
				error: { type: 'TypeError', message: 'broken endpoint' },
			});
			expect(record.attributes?.['error.id']).toEqual(expect.any(String));
			expect(telemetryService.captureMessage.mock.calls[0][1].extra).not.toHaveProperty('ps');
		} finally {
			service.dispose();
			envOption.quiet = previousQuiet;
			logManager.setBackend(new PrettyConsoleBackend({ output: () => undefined }));
		}
	});
});

describe('Point transfer role policy', () => {
	test.each([false, true])('enforces the sender’s permission (%s) before transferring points', async allowed => {
		const fixture = createService();
		fixture.authenticateService.authenticate.mockResolvedValue([{ id: 'sender', host: null }, null] as never);
		fixture.roleService.getUserPolicies.mockResolvedValue({ ...DEFAULT_POLICIES, canSendPoints: allowed });
		const sendPoints = vi.fn().mockResolvedValue({ success: true, senderBalance: 90 });
		const endpoint = new SendPoints({} as never, { getBalance: async () => 100, sendPoints } as never, { getUser: async () => ({ id: 'recipient', host: null }) } as never);
		const reply = createReply();
		try {
			await fixture.service.handleRequest({ name: 'point/send', meta: sendPointsMeta, params: sendPointsParams, exec: endpoint.exec } as never,
				{ method: 'POST', body: { userId: 'recipient', points: 10 }, query: {}, headers: {}, ip: '127.0.0.1' } as never, reply as never);
			if (allowed) {
				expect(sendPoints).toHaveBeenCalledWith('sender', 'recipient', 10);
				expect(reply.send).toHaveBeenCalledWith({ success: true, senderBalance: 90 });
			} else {
				expect(sendPoints).not.toHaveBeenCalled();
				expect(reply.code).toHaveBeenCalledWith(403);
				expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({ error: expect.objectContaining({ code: 'ROLE_PERMISSION_DENIED' }) }));
			}
		} finally { fixture.service.dispose(); }
	});
});

describe('ApiCallService IP logging', () => {
	const values = vi.fn();
	const execute = vi.fn<() => Promise<void>>();
	const warn = vi.fn();
	let service: ApiCallService;
	let histories: Map<string, Set<string>>;

	function logIp(userId: string, ip: string) {
		service['logIp']({ ip } as FastifyRequest, { id: userId } as MiLocalUser);
	}

	function insertedIps() {
		return values.mock.calls.map(([value]) => `${value.userId}/${value.ip}`);
	}

	beforeEach(() => {
		values.mockReset();
		execute.mockReset().mockResolvedValue(undefined);
		warn.mockReset();
		histories = new Map();
		const queryBuilder = {
			insert: () => queryBuilder,
			values: (value: unknown) => {
				values(value);
				return queryBuilder;
			},
			orIgnore: () => queryBuilder,
			execute,
		};
		service = Object.assign(Object.create(ApiCallService.prototype) as ApiCallService, {
			meta: { enableIpLogging: true },
			logger: { warn },
			userIpHistories: histories,
			userIpsRepository: { createQueryBuilder: () => queryBuilder },
		});
	});

	test.each([undefined, null, ''])('skips missing IP %s without reserving a history entry', ip => {
		logIp('alice', ip as string);
		expect(histories.size).toBe(0);
		expect(execute).not.toHaveBeenCalled();
	});

	test.each(['throw', 'reject'])('handles a database %s without recording request details in the warning', async mode => {
		const failure = new Error('private request detail');
		if (mode === 'throw') {
			execute.mockImplementationOnce(() => { throw failure; });
		} else {
			execute.mockRejectedValueOnce(failure);
		}
		logIp('alice', '192.0.2.1');
		await allSettled();
		expect(warn.mock.calls).toEqual([['Failed to record API client IP']]);
		logIp('alice', '192.0.2.1');
		logIp('alice', '2001:db8::1');
		await allSettled();
		expect(insertedIps()).toEqual(['alice/192.0.2.1', 'alice/2001:db8::1']);
	});

	test('records each IP of a user only once while it is remembered', () => {
		logIp('alice', '192.0.2.1');
		logIp('alice', '192.0.2.1');
		logIp('alice', '192.0.2.2');

		expect(insertedIps()).toEqual(['alice/192.0.2.1', 'alice/192.0.2.2']);
	});

	test('does nothing when IP logging is disabled', () => {
		Object.assign(service, { meta: { enableIpLogging: false } });

		logIp('alice', '192.0.2.1');

		expect(values).not.toHaveBeenCalled();
		expect(histories.size).toBe(0);
	});

	test('remembers at most 32 IPs per user, forgetting the oldest first', () => {
		for (let i = 0; i < 33; i++) logIp('alice', `192.0.2.${i}`);

		expect(histories.get('alice')!.size).toBe(32);
		expect(histories.get('alice')!.has('192.0.2.0')).toBe(false);

		// 忘れたIPは再度INSERTされる (ユニーク制約とorIgnoreにより記録内容は変わらない)
		logIp('alice', '192.0.2.0');
		expect(insertedIps().filter(x => x === 'alice/192.0.2.0')).toHaveLength(2);
	});

	test('remembers at most 20000 users, forgetting the oldest first', () => {
		for (let i = 0; i < 20_001; i++) logIp(`user-${i}`, '192.0.2.1');

		expect(histories.size).toBe(20_000);
		expect(histories.has('user-0')).toBe(false);
		expect(histories.has('user-20000')).toBe(true);
	});
});

describe('ApiCallService multipart requests', () => {
	const BOUNDARY = 'boundary';

	type Part = { name: string; value: string; filename?: string };

	function createBody(parts: Part[], end = true): Buffer {
		const chunks = parts.map(({ name, value, filename }) => filename != null
			? `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n${value}\r\n`
			: `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
		if (end) chunks.push(`--${BOUNDARY}--\r\n`);
		return Buffer.from(chunks.join(''));
	}

	const file: Part = { name: 'file', value: 'x', filename: 'a.bin' };

	// ファイルの終わりを確定させるため、次のパートの値の手前までを先に送り、残りを遅らせる
	function splitAfterFile(before: Part[], after: Part[]): [Buffer, Buffer] {
		const body = createBody([...before, file, ...after]).toString();
		const index = body.indexOf('\r\n\r\n', body.indexOf(`name="${after[0].name}"`, body.indexOf('name="file"'))) + 4;
		return [Buffer.from(body.slice(0, index)), Buffer.from(body.slice(index))];
	}

	let service: ApiCallService;
	let authenticate: ReturnType<typeof vi.fn>;
	let limit: ReturnType<typeof vi.fn>;
	let exec: ReturnType<typeof vi.fn>;
	let app: FastifyInstance;

	beforeEach(async () => {
		({ service, authenticate, limit } = createService());
		authenticate.mockImplementation(async token => {
			if (token == null) return [null, null];
			if (token !== 'token') throw new AuthenticationError('invalid token');
			return [{ id: 'alice' }, null];
		});
		exec = vi.fn(async () => ({ ok: true }));
		vi.spyOn(temp, 'createTemp');

		app = Fastify();
		await app.register(multipart, {
			limits: { fileSize: 1024, files: 1, fields: 3, fieldSize: 8, parts: 4 },
		});
		app.post('/upload', async (request, reply) => {
			await service.handleMultipartRequest({
				name: 'drive/files/create',
				meta: { requireCredential: true, requireFile: true, kind: 'write:drive', limit: { max: 120, duration: 3600000 } },
				params: {},
				exec,
			} as never, request as never, reply);
			return reply;
		});
	});

	afterEach(async () => {
		await app.close();
		service.dispose();
	});

	async function post(body: Buffer, delayedBody?: Buffer, authorization?: string) {
		const payload = new PassThrough();
		payload.write(body);
		if (delayedBody == null) {
			payload.end();
		} else {
			setTimeout(() => payload.end(delayedBody), 50);
		}
		return await app.inject({
			method: 'POST',
			url: '/upload',
			headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, ...(authorization ? { authorization } : {}) },
			payload,
		});
	}

	test.each([
		['missing', createBody([file]), undefined],
		['after the file', createBody([file, { name: 'i', value: 'token' }]), undefined],
		['after the file in a later chunk', ...splitAfterFile([], [{ name: 'i', value: 'token' }])],
	])('no credentials before the file: %s', async (_, body, delayedBody) => {
		const res = await post(body, delayedBody);

		expect(res.statusCode).toBe(401);
		expect(res.json().error.code).toBe('CREDENTIAL_REQUIRED');
		expect(res.headers['www-authenticate']).toBe('Bearer realm="Misskey"');
		expect(temp.createTemp).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});

	test('invalid Bearer takes precedence over a valid form token', async () => {
		const res = await post(createBody([{ name: 'i', value: 'token' }, file]), undefined, 'Bearer invalid');

		expect(res.statusCode).toBe(401);
		expect(res.json().error.code).toBe('AUTHENTICATION_FAILED');
		expect(temp.createTemp).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});

	test('invalid form token is rejected before creating a temporary file', async () => {
		const res = await post(createBody([{ name: 'i', value: 'invalid' }, file]));

		expect(res.statusCode).toBe(401);
		expect(temp.createTemp).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});

	test('rate-limited uploads do not create a temporary file', async () => {
		limit.mockResolvedValue({ info: { resetMs: Date.now() + 60000 } });
		const res = await post(createBody([file]), undefined, 'Bearer token');

		expect(res.statusCode).toBe(429);
		expect(res.headers['retry-after']).toBeDefined();
		expect(temp.createTemp).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});

	test('missing drive permission is rejected before creating a temporary file', async () => {
		authenticate.mockResolvedValue([{ id: 'alice' }, { permission: [] }]);
		const res = await post(createBody([file]), undefined, 'Bearer token');

		expect(res.statusCode).toBe(403);
		expect(temp.createTemp).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});

	test('Bearer authentication takes precedence and the rate limit is applied once', async () => {
		const res = await post(createBody([file, { name: 'i', value: 'invalid' }]), undefined, 'Bearer token');

		expect(res.statusCode).toBe(200);
		expect(authenticate).toHaveBeenCalledExactlyOnceWith('token');
		expect(limit).toHaveBeenCalledOnce();
		expect(exec).toHaveBeenCalledOnce();
	});

	test('fields sent after the file are passed to the endpoint', async () => {
		const res = await post(...splitAfterFile([{ name: 'i', value: 'token' }], [{ name: 'name', value: 'a.png' }, { name: 'comment', value: 'hello' }]));

		expect(res.statusCode).toBe(200);
		expect(exec).toHaveBeenCalledOnce();
		expect(exec.mock.calls[0][0]).toEqual({ i: 'token', name: 'a.png', comment: 'hello' });
	});

	test.each([
		['before', createBody([{ name: 'comment', value: 'x'.repeat(9) }, file]), undefined],
		['after', ...splitAfterFile([], [{ name: 'comment', value: 'x'.repeat(9) }])],
	])('too long field %s the file', async (_, body, delayedBody) => {
		const res = await post(body, delayedBody, 'Bearer token');

		expect(res.statusCode).toBe(413);
		expect(exec).not.toHaveBeenCalled();
	});

	test.each([
		['before', [...Array.from({ length: 4 }, (_, i) => ({ name: `f${i}`, value: 'x' })), file]],
		['after', [file, ...Array.from({ length: 4 }, (_, i) => ({ name: `f${i}`, value: 'x' }))]],
	])('too many fields %s the file', async (_, parts) => {
		const res = await post(createBody(parts), undefined, 'Bearer token');

		expect(res.statusCode).toBe(413);
		expect(exec).not.toHaveBeenCalled();
	});

	test('oversized file', async () => {
		const res = await post(createBody([{ ...file, value: 'x'.repeat(1025) }]), undefined, 'Bearer token');

		expect(res.statusCode).toBe(413);
		expect(exec).not.toHaveBeenCalled();
	});

	test('a second form token after the file cannot change the authenticated user', async () => {
		const res = await post(...splitAfterFile([{ name: 'i', value: 'token' }], [{ name: 'i', value: 'other' }]));

		expect(res.statusCode).toBe(400);
		expect(authenticate).toHaveBeenCalledExactlyOnceWith('token');
		expect(exec).not.toHaveBeenCalled();
	});

	test('too many files', async () => {
		const res = await post(createBody([file, { ...file, name: 'file2' }]), undefined, 'Bearer token');

		expect(res.statusCode).toBe(413);
		expect(exec).not.toHaveBeenCalled();
	});

	test.each([
		['no file', createBody([{ name: 'i', value: 'token' }])],
		['unterminated body', createBody([file, { name: 'name', value: 'a' }], false)],
	])('malformed request: %s', async (_, body) => {
		const res = await post(body, undefined, 'Bearer token');

		expect(res.statusCode).toBe(400);
		expect(exec).not.toHaveBeenCalled();
	});
});
