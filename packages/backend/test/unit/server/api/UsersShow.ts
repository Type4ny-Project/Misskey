/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { WebfingerLookupError } from '@/core/RemoteUserResolveService.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { StatusError } from '@/misc/status-error.js';
import UsersShow from '@/server/api/endpoints/users/show.js';

function createEndpoint(failure: Error, visibility = 'all') {
	const resolveUser = vi.fn().mockRejectedValue(failure);
	const warn = vi.fn();
	const endpoint = new UsersShow(
		{ ugcVisibilityForVisitor: visibility } as never,
		{} as never,
		{} as never,
		{} as never,
		{ resolveUser } as never,
		{ isModerator: async () => false } as never,
		{} as never,
		{ logger: { warn } } as never,
	);
	const call = () => endpoint.exec({ username: 'alice', host: 'remote.example' }, null, null);
	return { call, resolveUser, warn };
}

describe('users/show remote lookup', () => {
	test.each([
		new WebfingerLookupError('not-found', new StatusError('missing', 404)),
		new IdentifiableError('09d79f9e-64f1-4316-9cfa-e75c4d091574', 'Instance is blocked'),
	])('returns the same 404 for unavailable and blocked accounts', async err => {
		const { call, warn } = createEndpoint(err);
		await expect(call()).rejects.toMatchObject({ code: 'NO_SUCH_USER', httpStatusCode: 404 });
		expect(warn).not.toHaveBeenCalled();
	});

	test.each(['dns', 'upstream'] as const)('keeps the error code and reports %s as an upstream failure', async reason => {
		const { call, warn } = createEndpoint(new WebfingerLookupError(reason, new Error('alice@remote.example')));
		await expect(call()).rejects.toMatchObject({ code: 'FAILED_TO_RESOLVE_REMOTE_USER', httpStatusCode: 502 });
		expect(warn).toHaveBeenCalledWith(`failed to resolve remote user: WebFinger ${reason}`);
	});

	test.each([
		new Error('Instance is blocked'),
		new IdentifiableError('unrelated', 'Instance is blocked'),
		new StatusError('not from WebFinger', 404),
		new WebfingerLookupError('internal', new TypeError('unknown failure')),
	])('does not hide other failures as a missing user', async err => {
		const { call } = createEndpoint(err);
		await expect(call()).rejects.toMatchObject({ code: 'FAILED_TO_RESOLVE_REMOTE_USER', kind: 'server', httpStatusCode: undefined });
	});

	test('does not perform a remote lookup for a local-only visitor', async () => {
		const { call, resolveUser } = createEndpoint(new Error('not reached'), 'local');
		await expect(call()).rejects.toMatchObject({ code: 'NO_SUCH_USER', httpStatusCode: 404 });
		expect(resolveUser).not.toHaveBeenCalled();
	});
});
