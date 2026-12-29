/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { AbortError, FetchError } from 'node-fetch';
import { RemoteUserResolveService } from '@/core/RemoteUserResolveService.js';
import { StatusError } from '@/misc/status-error.js';
import type { Config } from '@/config.js';
import type { UsersRepository } from '@/models/_.js';
import type { MiRemoteUser } from '@/models/User.js';
import type { UtilityService } from '@/core/UtilityService.js';
import type { WebfingerService } from '@/core/WebfingerService.js';
import type { RemoteLoggerService } from '@/core/RemoteLoggerService.js';
import type { ApDbResolverService } from '@/core/activitypub/ApDbResolverService.js';
import type { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';

const staleDate = new Date(Date.now() - 1000 * 60 * 60 * 25);

function createRemoteUser(overrides: Partial<MiRemoteUser> = {}): MiRemoteUser {
	return {
		id: 'remoteuser1',
		username: 'alice',
		usernameLower: 'alice',
		host: 'remote.example',
		uri: 'https://remote.example/users/alice',
		lastFetchedAt: staleDate,
		...overrides,
	} as MiRemoteUser;
}

function createLogger() {
	const logger = {
		info: vi.fn(),
		succ: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		createSubLogger: () => logger,
	};
	return logger;
}

function createService(options: {
	user: MiRemoteUser | null,
	webfinger: WebfingerService['webfinger'],
	updatePerson?: ApPersonService['updatePerson'],
	createPerson?: ApPersonService['createPerson'],
}) {
	const stored = new Map<string, MiRemoteUser>();
	if (options.user) stored.set(options.user.id, options.user);

	const findOneBy = vi.fn(async (where: Record<string, unknown>) => {
		for (const u of stored.values()) {
			if (Object.entries(where).every(([k, v]) => (u as unknown as Record<string, unknown>)[k] === v)) return u;
		}
		return null;
	});
	const update = vi.fn(async () => ({ affected: 1 }));
	const logger = createLogger();
	const updatePerson = vi.fn(options.updatePerson ?? (async () => undefined));
	const createPerson = vi.fn(options.createPerson ?? (async () => { throw new Error('unexpected createPerson'); }));

	const service = new RemoteUserResolveService(
		{ host: 'local.example' } as Config,
		{ findOneBy, update } as unknown as UsersRepository,
		{
			toPuny: (host: string) => host.toLowerCase(),
			isUriLocal: () => false,
		} as unknown as UtilityService,
		{ webfinger: vi.fn(options.webfinger) } as unknown as WebfingerService,
		{ logger } as unknown as RemoteLoggerService,
		{} as ApDbResolverService,
		{ updatePerson, createPerson } as unknown as ApPersonService,
	);

	return { service, update, updatePerson, createPerson, logger };
}

const selfLink = {
	subject: 'acct:alice@remote.example',
	links: [{ rel: 'self', href: 'https://remote.example/users/alice' }],
};

describe('RemoteUserResolveService', () => {
	test.each([
		[new StatusError('Not Found', 404), 'not-found'],
		[new StatusError('Gone', 410), 'not-found'],
		[new StatusError('Too Many Requests', 429), 'upstream'],
		[new StatusError('Service Unavailable', 503), 'upstream'],
		[new AbortError('request timed out'), 'upstream'],
		[new FetchError('connection reset', 'system'), 'upstream'],
		[new SyntaxError('invalid response at port 404'), 'upstream'],
		[Object.assign(new Error('DNS'), { code: 'EAI_AGAIN' }), 'dns'],
		[Object.assign(new Error('DNS'), { code: 'ENOTFOUND' }), 'dns'],
	] as const)('classifies WebFinger failure %s without parsing error messages', async (cause, reason) => {
		const { service, createPerson } = createService({
			user: null,
			webfinger: async () => { throw cause; },
		});
		await expect(service.resolveUser('alice', 'remote.example')).rejects.toMatchObject({ reason, cause });
		expect(createPerson).not.toHaveBeenCalled();
	});

	test('does not convert an unexpected WebFinger exception into a remote failure', async () => {
		const cause = new TypeError('unexpected error 404');
		const { service } = createService({ user: null, webfinger: async () => { throw cause; } });
		await expect(service.resolveUser('alice', 'remote.example')).rejects.toMatchObject({ reason: 'internal', cause });
	});

	test('treats a missing self link as a bad upstream response', async () => {
		const { service } = createService({ user: null, webfinger: async () => ({ subject: '', links: [] }) });
		await expect(service.resolveUser('alice', 'remote.example')).rejects.toMatchObject({ reason: 'upstream' });
	});

	test('returns the existing user when WebFinger fails during resync', async () => {
		const user = createRemoteUser();
		const { service, update, updatePerson, logger } = createService({
			user,
			webfinger: async () => { throw new Error('request failed, reason: '); },
		});

		const result = await service.resolveUser('alice', 'remote.example');

		expect(result.id).toBe(user.id);
		expect(update).toHaveBeenCalledWith(user.id, expect.objectContaining({ lastFetchedAt: expect.any(Date) }));
		expect(updatePerson).not.toHaveBeenCalled();
		expect(logger.warn).toHaveBeenCalledOnce();
	});

	test('returns the existing user when updating the person fails during resync', async () => {
		const user = createRemoteUser();
		const { service, updatePerson, logger } = createService({
			user,
			webfinger: async () => selfLink,
			updatePerson: async () => { throw new Error('429 Too Many Requests'); },
		});

		const result = await service.resolveUser('alice', 'remote.example');

		expect(result.id).toBe(user.id);
		expect(updatePerson).toHaveBeenCalledWith(selfLink.links[0].href);
		expect(logger.warn).toHaveBeenCalledOnce();
	});

	test('returns the resynced user when resync succeeds', async () => {
		const user = createRemoteUser();
		const { service, updatePerson, logger } = createService({
			user,
			webfinger: async () => selfLink,
		});

		const result = await service.resolveUser('alice', 'remote.example');

		expect(result.id).toBe(user.id);
		expect(updatePerson).toHaveBeenCalledOnce();
		expect(logger.warn).not.toHaveBeenCalled();
	});

	test('still fails when an unknown user cannot be resolved', async () => {
		const { service, createPerson } = createService({
			user: null,
			webfinger: async () => { throw new Error('request failed, reason: '); },
		});

		await expect(service.resolveUser('alice', 'remote.example')).rejects.toThrow('Failed to WebFinger');
		expect(createPerson).not.toHaveBeenCalled();
	});
});
