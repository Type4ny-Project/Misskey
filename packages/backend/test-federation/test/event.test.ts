/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, test, beforeAll, vi } from 'vitest';
import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import * as Misskey from 'misskey-js';
import { assertNotificationReceived, createAccount, fetchAdmin, type LoginUser, resolveRemoteUser, sleep, waitForFollowRelation, WAIT_FOR_FEDERATION } from './utils.js';

const HOUR = 1000 * 60 * 60;

describe('Event', () => {
	let alice: LoginUser, bob: LoginUser, carol: LoginUser;
	let bobInA: Misskey.entities.UserDetailedNotMe, aliceInB: Misskey.entities.UserDetailedNotMe;
	let event: Misskey.entities.Event;
	let eventInB: Misskey.entities.Event;
	let eventStartAt: number;
	let fullEvent: Misskey.entities.Event;
	let fullEventStartAt: number;

	beforeAll(async () => {
		[alice, bob, carol] = await Promise.all([
			createAccount('a.test'),
			createAccount('b.test'),
			createAccount('a.test'),
		]);

		[bobInA, aliceInB] = await Promise.all([
			resolveRemoteUser('b.test', bob.id, alice),
			resolveRemoteUser('a.test', alice.id, bob),
		]);

		await bob.client.request('following/create', { userId: aliceInB.id });
		await waitForFollowRelation(bob, alice, 1);
	});

	async function listRemoteEvents(startAt: number): Promise<Misskey.entities.Event[]> {
		return await bob.client.request('events/list', {
			origin: 'remote',
			sinceDate: startAt - 1000,
			untilDate: startAt + 1000,
			limit: 100,
		});
	}

	async function waitForEventInB(startAt: number, uri: string): Promise<Misskey.entities.Event> {
		return await vi.waitFor(async () => {
			const events = await listRemoteEvents(startAt);
			const eventInB = events.find(event => event.uri === uri);
			strictEqual(eventInB != null, true);
			return eventInB!;
		}, WAIT_FOR_FEDERATION);
	}

	test('Create is delivered to followers and listed as remote', async () => {
		eventStartAt = Date.now() + 24 * HOUR;
		event = await alice.client.request('events/create', {
			title: 'Federated event',
			description: 'Event description',
			startAt: eventStartAt,
			endAt: eventStartAt + 2 * HOUR,
			place: 'Tokyo',
			capacity: 10,
			tags: ['misskey', 'federation'],
			url: 'https://example.com/event',
		});
		const uri = `https://a.test/events/${event.id}`;
		eventInB = await waitForEventInB(eventStartAt, uri);

		strictEqual(eventInB.uri, uri);
		strictEqual(eventInB.title, event.title);
		strictEqual(eventInB.description, event.description);
		strictEqual(eventInB.startAt, event.startAt);
		strictEqual(eventInB.endAt, event.endAt);
		strictEqual(eventInB.place, event.place);
		strictEqual(eventInB.capacity, event.capacity);
		deepStrictEqual(eventInB.tags, event.tags);
		strictEqual(eventInB.url, event.url);
		strictEqual(eventInB.goingCount, 1);
	});

	test('Unlisted event is not delivered', async () => {
		const startAt = Date.now() + 24 * HOUR;
		const unlisted = await alice.client.request('events/create', {
			title: 'Unlisted event',
			startAt,
			isListed: false,
		});
		const uri = `https://a.test/events/${unlisted.id}`;

		await sleep(1000);
		const events = await listRemoteEvents(startAt);
		strictEqual(events.some(event => event.uri === uri), false);
	});

	test('Local-only event is not delivered, and making an event local-only removes it from b', async () => {
		// 1日に作れるイベントの数に上限があるため、主催者を分ける
		const erin = await createAccount('a.test');
		const erinInB = await resolveRemoteUser('a.test', erin.id, bob);
		await bob.client.request('following/create', { userId: erinInB.id });
		await waitForFollowRelation(bob, erin, 1);

		const startAt = Date.now() + 24 * HOUR;
		const localOnly = await erin.client.request('events/create', { title: 'Local event', startAt, localOnly: true });
		const shared = await erin.client.request('events/create', { title: 'Shared event', startAt });
		const sharedUri = `https://a.test/events/${shared.id}`;
		// 後から作ったイベントが届いた時点で、先に作ったローカルのみのイベントは届いていない
		await waitForEventInB(startAt, sharedUri);
		strictEqual((await listRemoteEvents(startAt)).some(event => event.uri === `https://a.test/events/${localOnly.id}`), false);
		await rejects(async () => await bob.client.request('ap/show', { uri: `https://a.test/events/${localOnly.id}` }));

		await erin.client.request('events/update', { eventId: shared.id, localOnly: true });
		await vi.waitFor(async () => {
			strictEqual((await listRemoteEvents(startAt)).some(event => event.uri === sharedUri), false);
		}, WAIT_FOR_FEDERATION);
	});

	test('Remote participation is delivered to the host', async () => {
		const joined = await bob.client.request('events/join', { eventId: eventInB.id });
		strictEqual(joined.myParticipation?.status, 'going');

		const waitForBobInA = async (expected: boolean, goingCount: number) => {
			await vi.waitFor(async () => {
				const participants = await alice.client.request('events/participants', { eventId: event.id });
				strictEqual(participants.some(({ user }) => user.id === bobInA.id && user.host === 'b.test' && user.username === bob.username), expected);
				const eventInA = await alice.client.request('events/show', { eventId: event.id });
				strictEqual(eventInA.goingCount, goingCount);
			}, WAIT_FOR_FEDERATION);
		};

		await waitForBobInA(true, 2);

		await bob.client.request('events/leave', { eventId: eventInB.id });
		await waitForBobInA(false, 1);

		await bob.client.request('events/join', { eventId: eventInB.id });
		await waitForBobInA(true, 2);
	});

	test('Update is delivered and notifies remote participants', async () => {
		const newStartAt = eventStartAt + HOUR;
		const newTitle = 'Rescheduled event';

		await assertNotificationReceived(
			'b.test', bob,
			async () => await alice.client.request('events/update', { eventId: event.id, title: newTitle, startAt: newStartAt }),
			notification => notification.type === 'event' && notification.reason === 'rescheduled' && notification.event.id === eventInB.id,
			true,
		);

		await vi.waitFor(async () => {
			const updated = await bob.client.request('events/show', { eventId: eventInB.id });
			strictEqual(updated.title, newTitle);
			strictEqual(updated.startAt, new Date(newStartAt).toISOString());
		}, WAIT_FOR_FEDERATION);
	});

	test('Join is refused locally when the remote event is full', async () => {
		fullEventStartAt = Date.now() + 24 * HOUR;
		fullEvent = await alice.client.request('events/create', {
			title: 'Full event',
			startAt: fullEventStartAt,
			capacity: 1,
		});
		const uri = `https://a.test/events/${fullEvent.id}`;
		const fullEventInB = await waitForEventInB(fullEventStartAt, uri);

		strictEqual(fullEventInB.capacity, 1);
		strictEqual(fullEventInB.goingCount, 1);
		await rejects(
			async () => await bob.client.request('events/join', { eventId: fullEventInB.id }),
			(err: any) => {
				strictEqual(err.code, 'EVENT_FULL');
				return true;
			},
		);
	});

	test('Join is rejected by the host when the event became full after delivery', async () => {
		const startAt = Date.now() + 24 * HOUR;
		const rejectEvent = await alice.client.request('events/create', {
			title: 'Capacity two event',
			startAt,
			capacity: 2,
		});
		const uri = `https://a.test/events/${rejectEvent.id}`;
		const rejectEventInB = await waitForEventInB(startAt, uri);
		strictEqual(rejectEventInB.goingCount, 1);

		await carol.client.request('events/join', { eventId: rejectEvent.id });
		const eventInA = await alice.client.request('events/show', { eventId: rejectEvent.id });
		strictEqual(eventInA.goingCount, 2);

		// 参加はUpdateを送らないため、bのコピーはまだ1人のまま
		const staleEventInB = await bob.client.request('events/show', { eventId: rejectEventInB.id });
		strictEqual(staleEventInB.goingCount, 1);

		await assertNotificationReceived(
			'b.test', bob,
			async () => await bob.client.request('events/join', { eventId: rejectEventInB.id }),
			notification => notification.type === 'event' && notification.reason === 'rejected' && notification.event.id === rejectEventInB.id,
			true,
		);

		await vi.waitFor(async () => {
			const updated = await bob.client.request('events/show', { eventId: rejectEventInB.id });
			strictEqual(updated.myParticipation, null);
		}, WAIT_FOR_FEDERATION);
	});

	test('Cancel and delete are delivered', async () => {
		await alice.client.request('events/cancel', { eventId: event.id });
		await vi.waitFor(async () => {
			const cancelled = await bob.client.request('events/show', { eventId: eventInB.id });
			strictEqual(cancelled.isCancelled, true);
		}, WAIT_FOR_FEDERATION);

		await alice.client.request('events/delete', { eventId: event.id });
		await vi.waitFor(async () => await rejects(
			async () => await bob.client.request('events/show', { eventId: eventInB.id }),
			(err: any) => {
				strictEqual(err.code, 'NO_SUCH_EVENT');
				return true;
			},
		), WAIT_FOR_FEDERATION);
	});

	test('Unlisted event disappears on b', async () => {
		await alice.client.request('events/update', { eventId: fullEvent.id, isListed: false });
		const uri = `https://a.test/events/${fullEvent.id}`;

		await vi.waitFor(async () => {
			const events = await listRemoteEvents(fullEventStartAt);
			strictEqual(events.some(event => event.uri === uri), false);
		}, WAIT_FOR_FEDERATION);
	});

	test('ap/show resolves a remote event for a user who follows nobody', async () => {
		const dave = await createAccount('b.test');
		const startAt = Date.now() + 24 * HOUR;
		const freshEvent = await carol.client.request('events/create', {
			title: 'Fresh event',
			startAt,
		});
		const uri = `https://a.test/events/${freshEvent.id}`;

		const res = await vi.waitFor(async () => {
			const res = await dave.client.request('ap/show', { uri });
			strictEqual(res.type === 'Event', true);
			return res;
		}, WAIT_FOR_FEDERATION);
		strictEqual(res.object.uri, uri);
	});

	test('Events from an event-blocked host are refused while notes still arrive', async () => {
		const admin = await fetchAdmin('b.test');
		const startAt = Date.now() + 24 * HOUR;
		const known = await alice.client.request('events/create', { title: 'Known event', startAt });
		const knownInB = await waitForEventInB(startAt, `https://a.test/events/${known.id}`);

		await admin.client.request('admin/update-meta', { eventBlockedHosts: ['a.test'] });
		try {
			// 設定は非同期に全プロセスへ反映される
			await vi.waitFor(async () => {
				const events = await listRemoteEvents(startAt);
				strictEqual(events.some(event => event.id === knownInB.id), false);
			}, WAIT_FOR_FEDERATION);

			const blocked = await alice.client.request('events/create', { title: 'Blocked event', startAt });
			const { createdNote } = await alice.client.request('notes/create', { text: 'a note after the blocked event' });
			await vi.waitFor(async () => {
				const timeline = await bob.client.request('notes/timeline', { limit: 20 });
				strictEqual(timeline.some(note => note.uri === `https://a.test/notes/${createdNote.id}`), true);
				strictEqual(timeline.some(note => note.text?.includes('Blocked event')), false);
			}, WAIT_FOR_FEDERATION);
			await rejects(async () => await bob.client.request('ap/show', { uri: `https://a.test/events/${blocked.id}` }));

			// 受信済みのイベントには、中止の連絡が届き続ける
			await alice.client.request('events/cancel', { eventId: known.id });
			await vi.waitFor(async () => {
				const cancelled = await bob.client.request('events/show', { eventId: knownInB.id });
				strictEqual(cancelled.isCancelled, true);
			}, WAIT_FOR_FEDERATION);
		} finally {
			await admin.client.request('admin/update-meta', { eventBlockedHosts: [] });
		}
	});
});
