/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { effectScope, nextTick, shallowRef } from 'vue';
import type * as Misskey from 'misskey-js';
import type { EffectScope } from 'vue';
import { useOutboxBackfill } from '@/composables/use-outbox-backfill.js';

const { api } = vi.hoisted(() => ({ api: vi.fn() }));

vi.mock('@/i.js', () => ({ $i: { id: 'me' } }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: api }));

const createUser = (props: Partial<Misskey.entities.UserDetailed> = {}) =>
	({ id: 'remote', host: 'example.com', notesCount: 0, ...props }) as Misskey.entities.UserDetailed;

let scope: EffectScope;

beforeEach(() => {
	vi.useFakeTimers();
	api.mockReset();
	scope = effectScope();
});

afterEach(() => {
	scope.stop();
	vi.useRealTimers();
});

test('polls until the backfill ends', async () => {
	api.mockResolvedValueOnce({ status: 'running' }).mockResolvedValueOnce({ status: 'done' });
	const status = scope.run(() => useOutboxBackfill(() => createUser()))!;
	expect(status.value).toBe('running');
	await vi.advanceTimersByTimeAsync(2000);
	expect(status.value).toBe('done');
	await vi.advanceTimersByTimeAsync(60000);
	expect(api).toHaveBeenCalledTimes(2);
	expect(status.value).toBe('done');
});

test.each([{ host: null }, { notesCount: 1 }])('does not poll for %o', (props) => {
	const status = scope.run(() => useOutboxBackfill(() => createUser(props)))!;
	expect(status.value).toBeNull();
	expect(api).not.toHaveBeenCalled();
});

test('gives up after one minute even if a request is pending, ignoring its late response', async () => {
	let respond = (_: { status: string }) => {};
	api.mockReturnValue(new Promise(resolve => respond = resolve));
	const status = scope.run(() => useOutboxBackfill(() => createUser()))!;
	await vi.advanceTimersByTimeAsync(59999);
	expect(status.value).toBe('running');
	await vi.advanceTimersByTimeAsync(1);
	expect(status.value).toBeNull();
	expect(api.mock.calls[0][3].aborted).toBe(true);
	respond({ status: 'failed' });
	await vi.advanceTimersByTimeAsync(0);
	expect(status.value).toBeNull();
});

test('checks again when the user is refetched', async () => {
	api.mockResolvedValueOnce({ status: 'failed' }).mockResolvedValueOnce({ status: 'done' });
	const user = shallowRef(createUser());
	const status = scope.run(() => useOutboxBackfill(() => user.value))!;
	await vi.advanceTimersByTimeAsync(0);
	expect(status.value).toBe('failed');

	user.value = createUser();
	await nextTick();
	await vi.advanceTimersByTimeAsync(0);
	expect(status.value).toBe('done');

	user.value = createUser({ notesCount: 3 });
	await nextTick();
	expect(status.value).toBeNull();
	expect(api).toHaveBeenCalledTimes(2);
});

test('stops polling when disposed', async () => {
	api.mockResolvedValue({ status: 'running' });
	scope.run(() => useOutboxBackfill(() => createUser()));
	await vi.advanceTimersByTimeAsync(0);
	scope.stop();
	await vi.advanceTimersByTimeAsync(10000);
	expect(api).toHaveBeenCalledTimes(1);
});
