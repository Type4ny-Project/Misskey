/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import * as Redis from 'ioredis';
import { describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { InboxRuleService } from '@/core/InboxRuleService.js';
import { ApInboxService } from '@/core/activitypub/ApInboxService.js';
import type { InboxRuleCondFormulaValue } from '@/models/InboxRule.js';
import type { MiRemoteUser } from '@/models/User.js';
import type { IObject } from '@/core/activitypub/type.js';

const sender = { host: 'remote.example' } as MiRemoteUser;
const follow = { type: 'Follow', object: 'https://local.example/users/alice' };
const condition: InboxRuleCondFormulaValue = { id: 'follow', type: 'thisActivityIsFollow' };

function createService(opts?: {
	redisClient?: Redis.Redis;
	rules?: unknown[];
	instance?: Record<string, unknown> | null;
	silencedHosts?: string[];
}) {
	const listeners = new Map<string, ((...args: any[]) => void)[]>();
	const redisForSub = {
		on: vi.fn((event: string, fn: (...args: any[]) => void) => {
			listeners.set(event, [...(listeners.get(event) ?? []), fn]);
		}),
		off: vi.fn((event: string, fn: (...args: any[]) => void) => {
			listeners.set(event, (listeners.get(event) ?? []).filter(x => x !== fn));
		}),
		emit: (event: string, ...args: any[]) => {
			for (const fn of listeners.get(event) ?? []) fn(...args);
		},
	};
	const inboxRuleRepository = {
		find: vi.fn().mockResolvedValue(opts?.rules ?? []),
	};
	const federatedInstanceService = {
		fetch: vi.fn().mockResolvedValue(opts && 'instance' in opts ? opts.instance : { host: sender.host }),
	};
	const utilityService = {
		toPuny: (host: string) => host,
		isSilencedHost: (silencedHosts: string[], host: string) => silencedHosts.includes(host),
	};
	const dependencies = [
		opts?.redisClient ?? {},
		redisForSub,
		inboxRuleRepository,
		{ silencedHosts: opts?.silencedHosts ?? [] },
		{},
		utilityService,
		federatedInstanceService,
		{},
	] as unknown as ConstructorParameters<typeof InboxRuleService>;
	const service = new InboxRuleService(...dependencies);
	return Object.assign(service, {
		_mocks: { redisForSub, inboxRuleRepository, federatedInstanceService },
	});
}

describe('InboxRuleService follow request condition', () => {
	test.each([
		[follow, true],
		[{ type: 'Create', object: { type: 'Note', content: 'hello' } }, false],
		[{ type: 'Undo', object: follow }, false],
		[{ type: 'Accept', object: follow }, false],
	])('matches only the incoming Follow: %j', async (activity, expected) => {
		expect(await createService().evalCond(activity as IObject, sender, condition)).toBe(expected);
	});

	test('combines Follow with a server condition without matching notes or other servers', async () => {
		const service = createService();
		const formula: InboxRuleCondFormulaValue = {
			id: 'and', type: 'and', values: [
				condition,
				{ id: 'host', type: 'serverHost', value: sender.host },
			],
		};
		expect(await service.evalCond(follow, sender, formula)).toBe(true);
		expect(await service.evalCond({ type: 'Create', object: { type: 'Note' } } as IObject, sender, formula)).toBe(false);
		expect(await service.evalCond(follow, { ...sender, host: 'other.example' }, formula)).toBe(false);
		expect(await service.evalCond(follow, sender, { id: 'not', type: 'not', value: condition })).toBe(false);
	});
});

describe('InboxRuleService activity conditions', () => {
	test.each([
		['thisActivityIsReaction', { type: 'Like' }, true],
		['thisActivityIsReaction', { type: 'EmojiReaction' }, true],
		['thisActivityIsReaction', { type: 'EmojiReact' }, true],
		['thisActivityIsReaction', { type: 'Undo', object: { type: 'Like' } }, false],
		['thisActivityIsRenote', { type: 'Announce' }, true],
		['thisActivityIsRenote', { type: 'Create', object: { type: 'Note' } }, false],
		['thisActivityIsReply', { type: 'Create', object: { type: 'Note', inReplyTo: 'https://local.example/notes/1' } }, true],
		['thisActivityIsReply', { type: 'Create', object: { type: 'Note', inReplyTo: null } }, false],
		['thisActivityIsReply', { type: 'Create', object: { type: 'Question', inReplyTo: 'https://local.example/notes/1' } }, true],
	] as const)('%s: %j matches %s', async (type, activity, expected) => {
		expect(await createService().evalCond(activity as IObject, sender, { id: 'condition', type })).toBe(expected);
	});
});

describe('InboxRuleService hourly follow request conditions', () => {
	test.each(['userFollowRequestsLastHourMoreThanOrEq', 'serverFollowRequestsLastHourMoreThanOrEq'] as const)('%s includes the threshold and composes without matching notes', async type => {
		const service = createService();
		const rate: InboxRuleCondFormulaValue = { id: 'rate', type, value: 3 };
		expect(await service.evalCond(follow, sender, rate, { user: 2, server: 2 })).toBe(false);
		expect(await service.evalCond(follow, sender, rate, { user: 3, server: 3 })).toBe(true);
		expect(await service.evalCond({ type: 'Create', object: { type: 'Note' } } as IObject, sender, rate, { user: 3, server: 3 })).toBe(false);
		expect(await service.evalCond(follow, sender, {
			id: 'and', type: 'and', values: [condition, { id: 'or', type: 'or', values: [rate] }],
		}, { user: 3, server: 3 })).toBe(true);
		expect(await service.evalCond(follow, sender, { id: 'not', type: 'not', value: rate }, { user: 3, server: 3 })).toBe(false);
	});
});

test('hourly counters include each receipt, share server counts, isolate accounts and expire old receipts', async () => {
	const config = loadConfig();
	const redis = new Redis.Redis(config.redis.port, config.redis.host);
	const service = createService({ redisClient: redis });
	const suffix = randomUUID();
	const alice = { id: `alice-${suffix}`, host: `${suffix}.example` } as MiRemoteUser;
	const bob = { id: `bob-${suffix}`, host: alice.host } as MiRemoteUser;
	const other = { id: `other-${suffix}`, host: `other-${suffix}.example` } as MiRemoteUser;
	const keys = [alice, bob, other].flatMap(user => [`inboxFollowRequests:user:${user.id}`, `inboxFollowRequests:server:${user.host}`]);
	const now = Date.now();
	const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
	try {
		await redis.zadd(keys[0], now - 60 * 60 * 1000, 'expired', now - 60 * 60 * 1000 + 1, 'recent');
		expect(await service.recordFollowRequest(alice)).toEqual({ user: 2, server: 1 });
		expect(await service.recordFollowRequest(alice)).toEqual({ user: 3, server: 2 });
		expect(await service.recordFollowRequest(bob)).toEqual({ user: 1, server: 3 });
		expect(await service.recordFollowRequest(other)).toEqual({ user: 1, server: 1 });
		const rejectRule = {
			id: 'rate-rule', action: { type: 'reject' },
			condFormula: { id: 'and', type: 'and', values: [condition, { id: 'rate', type: 'userFollowRequestsLastHourMoreThanOrEq', value: 3 }] },
		};
		service._mocks.inboxRuleRepository.find.mockResolvedValue([rejectRule, rejectRule]);
		service.invalidateRulesCache();
		const inboxDependencies = {
			inboxRuleService: service,
			inboxRuleRepository: service._mocks.inboxRuleRepository,
			moderationLogService: { log: vi.fn() },
			follow: vi.fn().mockResolvedValue('accepted'),
			create: vi.fn().mockResolvedValue('created'),
		};
		const inbox = Object.create(ApInboxService.prototype) as ApInboxService;
		Object.defineProperties(inbox, Object.fromEntries(Object.entries(inboxDependencies).map(([key, value]) => [key, { value }])));
		expect(await inbox.performOneActivity(other, follow)).toBe('accepted');
		expect(await inbox.performOneActivity(other, follow)).toContain('skip: rejected by rule');
		expect(await inbox.performOneActivity(other, follow)).toContain('skip: rejected by rule');
		expect(inboxDependencies.follow).toHaveBeenCalledTimes(1);
		expect(inboxDependencies.moderationLogService.log).toHaveBeenCalledTimes(2);
		expect(await inbox.performOneActivity(other, { type: 'Create', object: { type: 'Note' } } as IObject)).toBe('created');
		expect(await redis.zcard(`inboxFollowRequests:user:${other.id}`)).toBe(4);
		expect(await redis.ttl(keys[0])).toBeGreaterThan(0);
		clock.mockReturnValue(now + 60 * 60 * 1000);
		expect(await service.recordFollowRequest(alice)).toEqual({ user: 1, server: 1 });
	} finally {
		clock.mockRestore();
		await redis.del(...keys);
		await redis.quit();
	}
});

describe('InboxRuleService caching and lazy instance lookup', () => {
	test('does not fetch federated instance for non-instance conditions', async () => {
		const service = createService();
		const formula: InboxRuleCondFormulaValue = {
			id: 'and', type: 'and', values: [
				condition,
				{ id: 'host', type: 'serverHost', value: sender.host },
			],
		};
		expect(await service.evalCond(follow, sender, formula)).toBe(true);
		expect(service._mocks.federatedInstanceService.fetch).not.toHaveBeenCalled();
	});

	test('fetches federated instance at most once across nested server conditions and short-circuits', async () => {
		const service = createService({
			instance: { host: sender.host, softwareName: 'mastodon', followersCount: 5, followingCount: 2 },
		});
		const formula: InboxRuleCondFormulaValue = {
			id: 'and', type: 'and', values: [
				{ id: 'sw', type: 'serverSoftware', value: 'mastodon' },
				{ id: 'pub', type: 'serverPubMoreThanOrEq', value: 3 },
				{ id: 'sub', type: 'serverSubLessThanOrEq', value: 10 },
			],
		};
		expect(await service.evalCond(follow, sender, formula)).toBe(true);
		expect(service._mocks.federatedInstanceService.fetch).toHaveBeenCalledTimes(1);

		const shortCircuitService = createService({
			instance: { host: sender.host, softwareName: 'mastodon', followersCount: 5, followingCount: 2 },
		});
		const shortCircuitFormula: InboxRuleCondFormulaValue = {
			id: 'and', type: 'and', values: [
				condition,
				{ id: 'sw', type: 'serverSoftware', value: 'mastodon' },
			],
		};
		expect(await shortCircuitService.evalCond({ type: 'Create', object: { type: 'Note' } } as IObject, sender, shortCircuitFormula)).toBe(false);
		expect(shortCircuitService._mocks.federatedInstanceService.fetch).not.toHaveBeenCalled();
	});

	test('evaluates serverIsSilenced directly from meta without fetching instance', async () => {
		const service = createService({ silencedHosts: [sender.host] });
		expect(await service.evalCond(follow, sender, { id: 'silenced', type: 'serverIsSilenced' })).toBe(true);
		expect(service._mocks.federatedInstanceService.fetch).not.toHaveBeenCalled();
	});

	test('caches getRules() in memory and invalidates on inboxRulesUpdated internal event', async () => {
		const ruleA = { id: 'a' };
		const ruleB = { id: 'b' };
		const service = createService({ rules: [ruleA] });

		expect(await service.getRules()).toEqual([ruleA]);
		expect(await service.getRules()).toEqual([ruleA]);
		expect(service._mocks.inboxRuleRepository.find).toHaveBeenCalledTimes(1);

		service._mocks.inboxRuleRepository.find.mockResolvedValue([ruleB]);
		service._mocks.redisForSub.emit('message', 'host', JSON.stringify({
			channel: 'internal',
			message: { type: 'inboxRulesUpdated', body: null },
		}));

		expect(await service.getRules()).toEqual([ruleB]);
		expect(service._mocks.inboxRuleRepository.find).toHaveBeenCalledTimes(2);
	});
});

test.each([
	[{ type: 'Note', inReplyTo: 'https://local.example/notes/1' }, true],
	[{ type: 'Note', inReplyTo: null }, false],
	[{ type: 'Question', inReplyTo: 'https://local.example/notes/1' }, true],
])('reply rules and import share a URL-referenced Create.object: %j', async (note, rejected) => {
	const resolvedNote = { ...note, id: 'https://remote.example/notes/2' } as IObject;
	const resolve = vi.fn(async (object: string | IObject) => typeof object === 'string' ? resolvedNote : object);
	const resolver = { resolve };
	const createNote = vi.fn().mockResolvedValue('created');
	const replyRule = {
		id: 'reply-rule', action: { type: 'reject' },
		condFormula: { id: 'or', type: 'or', values: [
			{ id: 'reply-1', type: 'thisActivityIsReply' },
			{ id: 'reply-2', type: 'thisActivityIsReply' },
		] },
	};
	const inboxRuleService = createService({ rules: [replyRule] });
	const dependencies = {
		inboxRuleService,
		inboxRuleRepository: inboxRuleService._mocks.inboxRuleRepository,
		moderationLogService: { log: vi.fn() },
		apResolverService: { createResolver: vi.fn().mockResolvedValue(resolver) },
		createNote,
		logger: { info: vi.fn(), error: vi.fn() },
	};
	const inbox = Object.create(ApInboxService.prototype) as ApInboxService;
	Object.defineProperties(inbox, Object.fromEntries(Object.entries(dependencies).map(([key, value]) => [key, { value }])));
	const result = await inbox.performOneActivity(sender, { type: 'Create', id: 'https://remote.example/activities/2', object: 'https://remote.example/notes/2' } as IObject);
	expect(resolve.mock.calls.filter(([object]) => typeof object === 'string')).toHaveLength(1);
	if (rejected) {
		expect(result).toContain('skip: rejected by rule');
		expect(createNote).not.toHaveBeenCalled();
	} else {
		expect(createNote).toHaveBeenCalledWith(resolver, sender, resolvedNote, false, expect.objectContaining({ object: resolvedNote }));
	}
});

test('queue retries do not add Follow receipts or extend their one-hour window', async () => {
	const config = loadConfig();
	const redis = new Redis.Redis(config.redis.port, config.redis.host);
	const rateRule = {
		id: 'rate', action: { type: 'reject' },
		condFormula: { id: 'count', type: 'userFollowRequestsLastHourMoreThanOrEq', value: 2 },
	};
	const service = createService({ redisClient: redis, rules: [rateRule] });
	const suffix = randomUUID();
	const actor = { id: suffix, host: `${suffix}.example`, lastFetchedAt: new Date() } as MiRemoteUser;
	const keys = [`inboxFollowRequests:user:${actor.id}`, `inboxFollowRequests:server:${actor.host}`];
	const now = Date.now();
	const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
	const followHandler = vi.fn().mockRejectedValueOnce(new Error('retry')).mockResolvedValue('ok');
	const dependencies = {
		inboxRuleService: service,
		inboxRuleRepository: service._mocks.inboxRuleRepository,
		moderationLogService: { log: vi.fn() },
		follow: followHandler,
	};
	const inbox = Object.create(ApInboxService.prototype) as ApInboxService;
	Object.defineProperties(inbox, Object.fromEntries(Object.entries(dependencies).map(([key, value]) => [key, { value }])));
	const receipt = { id: `job-${suffix}`, timestamp: now };
	try {
		await expect(inbox.performActivity(actor, follow, undefined, receipt)).rejects.toThrow('retry');
		clock.mockReturnValue(now + 1000);
		expect(await inbox.performActivity(actor, follow, undefined, receipt)).toBe('ok');
		expect(await redis.zscore(keys[0], receipt.id)).toBe(String(now));
		expect(await inbox.performActivity(actor, follow, undefined, { ...receipt, id: `${receipt.id}-next` })).toContain('skip: rejected by rule');
		expect(await redis.zcard(keys[0])).toBe(2);
		expect(await redis.zcard(keys[1])).toBe(2);
		clock.mockReturnValue(now + 60 * 60 * 1000);
		expect(await inbox.performActivity(actor, follow, undefined, receipt)).toBe('ok');
		expect(await redis.zcard(keys[0])).toBe(0);
	} finally {
		clock.mockRestore();
		await redis.del(...keys);
		await redis.quit();
	}
});

describe('InboxRuleService caching and lazy instance lookup', () => {
	test('does not fetch federated instance for non-instance conditions', async () => {
		const service = createService();
		const formula: InboxRuleCondFormulaValue = {
			id: 'and', type: 'and', values: [
				condition,
				{ id: 'host', type: 'serverHost', value: sender.host },
			],
		};
		expect(await service.evalCond(follow, sender, formula)).toBe(true);
		expect(service._mocks.federatedInstanceService.fetch).not.toHaveBeenCalled();
	});

	test('fetches federated instance at most once across nested server conditions and short-circuits', async () => {
		const service = createService({
			instance: { host: sender.host, softwareName: 'mastodon', followersCount: 5, followingCount: 2 },
		});
		const formula: InboxRuleCondFormulaValue = {
			id: 'and', type: 'and', values: [
				{ id: 'sw', type: 'serverSoftware', value: 'mastodon' },
				{ id: 'pub', type: 'serverPubMoreThanOrEq', value: 3 },
				{ id: 'sub', type: 'serverSubLessThanOrEq', value: 10 },
			],
		};
		expect(await service.evalCond(follow, sender, formula)).toBe(true);
		expect(service._mocks.federatedInstanceService.fetch).toHaveBeenCalledTimes(1);

		const shortCircuitService = createService({
			instance: { host: sender.host, softwareName: 'mastodon', followersCount: 5, followingCount: 2 },
		});
		const shortCircuitFormula: InboxRuleCondFormulaValue = {
			id: 'and', type: 'and', values: [
				condition,
				{ id: 'sw', type: 'serverSoftware', value: 'mastodon' },
			],
		};
		expect(await shortCircuitService.evalCond({ type: 'Create', object: { type: 'Note' } } as IObject, sender, shortCircuitFormula)).toBe(false);
		expect(shortCircuitService._mocks.federatedInstanceService.fetch).not.toHaveBeenCalled();
	});

	test('evaluates serverIsSilenced directly from meta without fetching instance', async () => {
		const service = createService({ silencedHosts: [sender.host] });
		expect(await service.evalCond(follow, sender, { id: 'silenced', type: 'serverIsSilenced' })).toBe(true);
		expect(service._mocks.federatedInstanceService.fetch).not.toHaveBeenCalled();
	});

	test('caches getRules() in memory and invalidates on inboxRulesUpdated internal event', async () => {
		const ruleA = { id: 'a' };
		const ruleB = { id: 'b' };
		const service = createService({ rules: [ruleA] });

		expect(await service.getRules()).toEqual([ruleA]);
		expect(await service.getRules()).toEqual([ruleA]);
		expect(service._mocks.inboxRuleRepository.find).toHaveBeenCalledTimes(1);

		service._mocks.inboxRuleRepository.find.mockResolvedValue([ruleB]);
		service._mocks.redisForSub.emit('message', 'host', JSON.stringify({
			channel: 'internal',
			message: { type: 'inboxRulesUpdated', body: null },
		}));

		expect(await service.getRules()).toEqual([ruleB]);
		expect(service._mocks.inboxRuleRepository.find).toHaveBeenCalledTimes(2);
	});
});
