/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'node:assert';
import { beforeAll, describe, test } from 'vitest';
import { api, castAsError, signup, uploadFile } from '../utils.js';
import type * as misskey from 'misskey-js';

const HOUR = 1000 * 60 * 60;

describe('Event participation', () => {
	let host: misskey.entities.SignupResponse;
	let bob: misskey.entities.SignupResponse;
	let carol: misskey.entities.SignupResponse;

	async function createEvent(params: Partial<misskey.entities.EventsCreateRequest> = {}) {
		const res = await api('events/create', { title: 'event', startAt: Date.now() + HOUR * 48, ...params }, host);
		assert.strictEqual(res.status, 200);
		return res.body;
	}

	async function show(eventId: string, user: misskey.entities.SignupResponse) {
		const res = await api('events/show', { eventId }, user);
		assert.strictEqual(res.status, 200);
		return res.body;
	}

	async function eventNotifications(eventId: string, user: misskey.entities.SignupResponse) {
		const res = await api('i/notifications', { limit: 100, includeTypes: ['event'] }, user);
		assert.strictEqual(res.status, 200);
		return res.body.flatMap(x => x.type === 'event' && x.event.id === eventId ? [x.reason] : []);
	}

	async function waitForNotifications(eventId: string, user: misskey.entities.SignupResponse, expected: string[]) {
		for (let i = 0; i < 20; i++) {
			if ((await eventNotifications(eventId, user)).length >= expected.length) break;
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		assert.deepStrictEqual(await eventNotifications(eventId, user), expected);
	}

	beforeAll(async () => {
		host = await signup({ username: 'alice' });
		bob = await signup({ username: 'bob' });
		carol = await signup({ username: 'carol' });
		const res = await api('admin/roles/update-default-policies', { policies: { eventCreationDailyLimit: 100 } as never }, host);
		assert.strictEqual(res.status, 204);
	}, 1000 * 60 * 2);

	test('the host participates from the start, and others can join, switch and leave', async () => {
		const event = await createEvent({ place: 'Somewhere', isOnline: true, isAllDay: true });
		assert.strictEqual(event.goingCount, 1);
		assert.deepStrictEqual(event.participants.map(x => x.id), [host.id]);
		assert.deepStrictEqual(event.myParticipation, { status: 'going', reminder: 'hour' });
		assert.strictEqual(event.place, 'Somewhere');
		assert.strictEqual(event.isOnline, true);
		assert.strictEqual(event.isAllDay, true);

		const joined = await api('events/join', { eventId: event.id }, bob);
		assert.strictEqual(joined.body.goingCount, 2);
		assert.strictEqual(joined.body.myParticipation?.status, 'going');
		assert.strictEqual((await api('events/join', { eventId: event.id }, bob)).body.goingCount, 2);

		const reminder = await api('events/set-reminder', { eventId: event.id, reminder: 'both' }, bob);
		assert.strictEqual(reminder.body.myParticipation?.reminder, 'both');

		const interested = await api('events/join', { eventId: event.id, status: 'interested' }, bob);
		assert.strictEqual(interested.body.goingCount, 1);
		assert.strictEqual(interested.body.interestedCount, 1);
		assert.deepStrictEqual(interested.body.myParticipation, { status: 'interested', reminder: 'both' });

		const participants = await api('events/participants', { eventId: event.id, status: 'interested' });
		assert.deepStrictEqual(participants.body.map(x => x.user.id), [bob.id]);

		const left = await api('events/leave', { eventId: event.id }, bob);
		assert.strictEqual(left.body.myParticipation, null);
		assert.strictEqual(left.body.interestedCount, 0);
		const error = await api('events/set-reminder', { eventId: event.id, reminder: 'both' }, bob);
		assert.strictEqual(castAsError(error.body as any).error.code, 'NOT_PARTICIPATING');
	});

	test('simultaneous requests never exceed the capacity', async () => {
		const event = await createEvent({ capacity: 2 });
		const results = await Promise.all([bob, carol].map(user => api('events/join', { eventId: event.id }, user)));
		assert.deepStrictEqual(results.map(x => x.status).toSorted(), [200, 400]);
		assert.strictEqual(castAsError(results.find(x => x.status === 400)!.body as any).error.code, 'EVENT_FULL');
		assert.strictEqual((await show(event.id, bob)).goingCount, 2);
	});

	test('participants are notified of a new schedule and a cancellation, and only the host can cancel', async () => {
		const event = await createEvent();
		await api('events/join', { eventId: event.id }, bob);
		await api('events/update', { eventId: event.id, title: 'renamed' }, host);
		await api('events/update', { eventId: event.id, startAt: Date.now() + HOUR * 72 }, host);
		await waitForNotifications(event.id, bob, ['rescheduled']);

		assert.strictEqual((await api('events/cancel', { eventId: event.id }, bob)).status, 400);
		const cancelled = await api('events/cancel', { eventId: event.id }, host);
		assert.strictEqual(cancelled.body.isCancelled, true);
		await waitForNotifications(event.id, bob, ['cancelled', 'rescheduled']);
		assert.deepStrictEqual(await eventNotifications(event.id, host), []);
		assert.deepStrictEqual(await eventNotifications(event.id, carol), []);

		const closed = await api('events/join', { eventId: event.id }, carol);
		assert.strictEqual(castAsError(closed.body as any).error.code, 'EVENT_CLOSED');
		assert.strictEqual((await api('events/resume', { eventId: event.id }, host)).body.isCancelled, false);
	});

	test('an unlisted event is found only through its channel, its URL and the schedule of participants', async () => {
		const channel = (await api('channels/create', { name: 'channel' }, host)).body;
		const listed = await createEvent({ channelId: channel.id });
		const unlisted = await createEvent({ channelId: channel.id, isListed: false });
		const ids = (events: misskey.entities.Event[]) => events.map(x => x.id).filter(id => id === listed.id || id === unlisted.id);

		assert.deepStrictEqual(ids((await api('events/list', { limit: 100, includeChannelEvents: true }, bob)).body), [listed.id]);
		assert.deepStrictEqual(ids((await api('events/list', { limit: 100, channelId: channel.id }, bob)).body), [listed.id, unlisted.id]);
		assert.strictEqual((await show(unlisted.id, bob)).isListed, false);

		assert.deepStrictEqual(ids((await api('events/list', { limit: 100, followingChannelsOnly: true }, bob)).body), []);
		await api('channels/follow', { channelId: channel.id }, bob);
		assert.deepStrictEqual(ids((await api('events/list', { limit: 100, followingChannelsOnly: true }, bob)).body), [listed.id]);

		await api('events/join', { eventId: unlisted.id }, bob);
		assert.deepStrictEqual(ids((await api('events/my-schedule', { limit: 100 }, bob)).body), [unlisted.id]);

		await api('channels/update', { channelId: channel.id, isUnlisted: true }, host);
		assert.deepStrictEqual(ids((await api('events/list', { limit: 100, includeChannelEvents: true }, bob)).body), [listed.id]);
		assert.deepStrictEqual(ids((await api('events/list', { limit: 100, includeChannelEvents: true }, carol)).body), []);
	});

	test('a user blocked by the host cannot join', async () => {
		const event = await createEvent();
		await api('blocking/create', { userId: carol.id }, host);
		const res = await api('events/join', { eventId: event.id }, carol);
		assert.strictEqual(castAsError(res.body as any).error.code, 'YOU_HAVE_BEEN_BLOCKED');
		await api('blocking/delete', { userId: carol.id }, host);
	});

	test('only the host\'s own image can be used', async () => {
		const mine = (await uploadFile(host)).body!;
		const others = (await uploadFile(bob)).body!;
		const event = (await api('events/create', { title: 'image', startAt: Date.now() + HOUR, imageId: others.id }, host));
		assert.strictEqual(castAsError(event.body as any).error.code, 'NO_SUCH_IMAGE');
		const created = await api('events/create', { title: 'image', startAt: Date.now() + HOUR, imageId: mine.id }, host);
		assert.strictEqual(created.body.imageId, mine.id);
		assert.ok(created.body.imageUrl);
	});
});
