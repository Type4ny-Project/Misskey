/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setImmediate } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { ApInboxService } from '@/core/activitypub/ApInboxService.js';
import { ApNoteService } from '@/core/activitypub/models/ApNoteService.js';
import type { IPost, IUpdate } from '@/core/activitypub/type.js';
import type { MiRemoteUser } from '@/models/User.js';

const actorUri = 'https://remote.example/users/alice';

test('relay announcements check the target once under its lock and publish only new notes', async () => {
	const uri = 'https://remote.example/notes/1';
	const redisClient = { set: vi.fn().mockResolvedValue('OK'), get: vi.fn() };
	const utilityService = { isFederationAllowedUri: () => true, isUriLocal: () => false };
	const hasNoteFromApId = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	const apDbResolverService = { hasNoteFromApId };
	const createNote = vi.fn().mockResolvedValue({ id: '1' });
	const apNoteService = Object.assign(Object.create(ApNoteService.prototype), {
		redisClient, utilityService, apDbResolverService,
	});
	Object.defineProperty(apNoteService, 'createNote', { value: createNote });
	const publishNotesStream = vi.fn();
	const service: ApInboxService = Object.assign(Object.create(ApInboxService.prototype), {
		redisClient, utilityService, apDbResolverService, apNoteService,
		relayService: { isRelayActor: () => true },
		logger: { info: vi.fn() },
		noteEntityService: { pack: vi.fn().mockResolvedValue({ id: '1' }) },
		globalEventService: { publishNotesStream },
	});
	const target: IPost = { type: 'Note', id: uri, attributedTo: actorUri };
	for (const id of ['https://relay.example/announce/1', uri]) {
		await service['announceNote']({ uri: actorUri } as MiRemoteUser, { type: 'Announce', actor: actorUri, id, object: target }, target);
	}
	expect(redisClient.set.mock.calls.map(call => call[0])).toEqual([
		'lock:ap-object:https://relay.example/announce/1', `lock:ap-object:${uri}`, `lock:ap-object:${uri}`,
	]);
	expect(hasNoteFromApId.mock.calls).toEqual([[uri], [uri]]);
	expect(createNote).toHaveBeenCalledTimes(1);
	expect(createNote).toHaveBeenCalledWith(uri, undefined, undefined, true);
	expect(publishNotesStream).toHaveBeenCalledTimes(1);
});

test('stale actor refreshes coalesce while pending and retry after either outcome', async () => {
	const refresh = Promise.withResolvers<void>();
	const refreshActor = vi.fn().mockReturnValueOnce(refresh.promise)
		.mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue(undefined);
	const updatePerson = vi.fn((uri: string, resolver?: object) => resolver ? Promise.resolve() : refreshActor(uri));
	const person = { type: 'Person', id: actorUri };
	const resolver = { resolve: vi.fn().mockResolvedValue(person) };
	const error = vi.fn();
	const service: ApInboxService = Object.assign(Object.create(ApInboxService.prototype), {
		staleActorRefreshes: new Set(),
		apResolverService: { createResolver: () => resolver },
		apPersonService: { updatePerson },
		// Type4ny の受信ルールは、ルールが無い状態で評価させる
		inboxRuleService: { getRules: vi.fn().mockResolvedValue([]) },
		logger: { error, debug: vi.fn() },
	});
	const actor = { uri: actorUri, lastFetchedAt: null } as MiRemoteUser;
	const deliver = () => service.performActivity(actor, { type: 'Unknown' });

	await Promise.all(Array.from({ length: 50 }, deliver));
	await setImmediate();
	expect(refreshActor.mock.calls).toEqual([[actorUri]]);
	const update: IUpdate = { id: `${actorUri}#update`, type: 'Update', actor: actorUri, object: person };
	await expect(service.performActivity(actor, update)).resolves.toBe('ok: Person updated');
	expect(updatePerson).toHaveBeenLastCalledWith(actorUri, resolver, person);
	await deliver();
	await setImmediate();
	expect(refreshActor).toHaveBeenCalledTimes(1);

	refresh.resolve();
	await setImmediate();
	await deliver();
	await setImmediate();
	expect(refreshActor).toHaveBeenCalledTimes(2);
	expect(error).toHaveBeenCalledWith(new Error('fetch failed'));

	await deliver();
	await setImmediate();
	expect(refreshActor).toHaveBeenCalledTimes(3);
});
