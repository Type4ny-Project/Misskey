/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setImmediate } from 'node:timers/promises';
import { describe, expect, test, vi } from 'vitest';
import { ApInboxService } from '@/core/activitypub/ApInboxService.js';
import { ApNoteService } from '@/core/activitypub/models/ApNoteService.js';
import type { IAnnounce, IPost, IUpdate } from '@/core/activitypub/type.js';
import type { MiRemoteUser } from '@/models/User.js';
import type { MiNote } from '@/models/Note.js';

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

describe('Announce', () => {
	const noteUri = 'https://remote.example/notes/1';

	const createService = (renote: Partial<MiNote>) => {
		const create = vi.fn().mockResolvedValue(undefined);
		const service: ApInboxService = Object.assign(Object.create(ApInboxService.prototype), {
			staleActorRefreshes: new Set([actorUri]),
			inboxRuleService: { getRules: vi.fn().mockResolvedValue([]) },
			logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn() },
			apResolverService: { createResolver: () => ({ resolve: vi.fn().mockResolvedValue({ type: 'Note', id: noteUri }) }) },
			relayService: { isRelayActor: vi.fn().mockResolvedValue(false) },
			utilityService: { isFederationAllowedUri: () => true },
			redisClient: { set: vi.fn().mockResolvedValue('OK'), get: vi.fn().mockResolvedValue(null), del: vi.fn() },
			apDbResolverService: { hasNoteFromApId: vi.fn().mockResolvedValue(false) },
			apNoteService: {
				resolveNote: vi.fn().mockResolvedValue({
					id: 'renote',
					userHost: 'remote.example',
					localOnly: false,
					text: null,
					cw: null,
					replyId: null,
					hasPoll: false,
					fileIds: [],
					...renote,
				}),
			},
			noteEntityService: { isVisibleForMe: vi.fn().mockResolvedValue(true) },
			apAudienceService: { parseAudience: vi.fn().mockResolvedValue({ visibility: 'public', visibleUsers: [] }) },
			idService: { parse: () => ({ date: new Date(0) }) },
			noteCreateService: { create },
		});
		return { service, create };
	};

	const announce = (service: ApInboxService) => {
		const activity: IAnnounce = { type: 'Announce', id: 'https://remote.example/activities/1', actor: actorUri, object: noteUri };
		return service.performActivity({ uri: actorUri, lastFetchedAt: new Date(), isSuspended: false } as MiRemoteUser, activity);
	};

	test('通常のノートはリノートとして作成される', async () => {
		const { service, create } = createService({});
		await announce(service);
		expect(create).toHaveBeenCalledTimes(1);
	});

	test('引用はリノートとして作成される', async () => {
		const { service, create } = createService({ renoteId: 'quoted', text: 'quote' });
		await announce(service);
		expect(create).toHaveBeenCalledTimes(1);
	});

	test('引用でないリノートはリノートできない', async () => {
		const { service, create } = createService({ renoteId: 'renoted' });
		await expect(announce(service)).resolves.toBe('skip: cannot renote pure renote');
		expect(create).not.toHaveBeenCalled();
	});
});
