/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { FanoutTimelineService, TimelineReadError } from '@/core/FanoutTimelineService.js';
import { FanoutTimelineEndpointService } from '@/core/FanoutTimelineEndpointService.js';
import type { FanoutTimelineName } from '@/core/FanoutTimelineService.js';

const names: FanoutTimelineName[] = ['localTimeline', 'localTimelineWithReplies'];

function setup(result: unknown) {
	const lrange = vi.fn();
	const exec = vi.fn(async () => {
		if (result instanceof Error) throw result;
		return result;
	});
	const cache = new FanoutTimelineService({ pipeline: () => ({ lrange, exec }) } as never, {} as never);
	const timeline = new FanoutTimelineEndpointService(
		{} as never, {} as never, {} as never, {} as never, cache, {} as never, {} as never,
	);
	const dbFallback = vi.fn(async () => []);
	const read = (useDbFallback = true) => timeline.getMiNotes({
		redisTimelines: names, untilId: null, sinceId: null, limit: 10,
		useDbFallback, dbFallback, excludePureRenotes: false, allowPartial: false,
	});
	return { cache, dbFallback, read, lrange, exec };
}

describe('FanoutTimelineService merged lists', () => {
	test.each([
		{ until: null, since: null, want: ['f', 'e', 'd', 'c', 'b', 'a'] },
		{ until: 'e', since: null, want: ['d', 'c', 'b', 'a'] },
		{ until: null, since: 'b', want: ['c', 'd', 'e', 'f'] },
		{ until: 'f', since: 'b', want: ['e', 'd', 'c'] },
		{ until: 'a', since: 'b', want: [] },
	])('sorts out-of-order entries once with exclusive boundaries $until / $since', async ({ until, since, want }) => {
		const { cache, exec, lrange } = setup([[null, ['b', 'd', 'e', 'b']], [null, ['a', 'c', 'd', 'f']]]);
		expect(await cache.getMergedIds(names, until, since)).toEqual(want);
		expect(lrange.mock.calls).toEqual(names.map(n => [`list:${n}`, 0, -1]));
		expect(exec).toHaveBeenCalledOnce();
	});

	test.each([
		{ result: new Error('transport failure') },
		{ result: null },
		{ result: [[null, []]] },
		{ result: [[null, ['a']], undefined] },
		{ result: [[null, ['c']], [new Error('connection lost'), undefined]] },
		{ result: [[null, undefined], [null, []]] },
		{ result: [[null, ['c']], [null, [null]]] },
	])('does not return partial lists or move failed Redis reads to the DB ($#)', async ({ result }) => {
		const { read, dbFallback } = setup(result);
		await expect(read()).rejects.toBeInstanceOf(TimelineReadError);
		expect(dbFallback).not.toHaveBeenCalled();
	});

	test('empty lists still use the configured DB fallback', async () => {
		const { read, dbFallback } = setup([[null, []], [null, []]]);
		expect(await read(false)).toEqual([]);
		expect(dbFallback).not.toHaveBeenCalled();
		expect(await read()).toEqual([]);
		expect(dbFallback).toHaveBeenCalledExactlyOnceWith(null, null, 10);
	});
});
