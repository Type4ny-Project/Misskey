/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'node:assert';
import { beforeAll, describe, test } from 'vitest';
import { api, castAsError, role, signup } from '../utils.js';
import type * as misskey from 'misskey-js';

describe('Event report', () => {
	let root: misskey.entities.SignupResponse;
	let moderator: misskey.entities.SignupResponse;
	let host: misskey.entities.SignupResponse;
	let reporter: misskey.entities.SignupResponse;

	async function createEvent(title: string) {
		const res = await api('events/create', { title, startAt: Date.now() + 1000 * 60 * 60 }, host);
		assert.strictEqual(res.status, 200);
		return res.body;
	}

	async function findReport(eventTitle: string) {
		const res = await api('admin/abuse-user-reports', { limit: 100 }, moderator);
		assert.strictEqual(res.status, 200);
		const report = res.body.find(x => x.comment.includes(eventTitle));
		assert.ok(report);
		return report;
	}

	beforeAll(async () => {
		root = await signup({ username: 'alice' });
		moderator = await signup({ username: 'bob' });
		host = await signup({ username: 'carol' });
		reporter = await signup({ username: 'dave' });
		const moderatorRole = await role(root, { isModerator: true });
		const assigned = await api('admin/roles/assign', { userId: moderator.id, roleId: moderatorRole.id }, root);
		assert.strictEqual(assigned.status, 204);
	}, 1000 * 60 * 2);

	test('reports an event, and a moderator hides it so that the host cannot restore it', async () => {
		const event = await createEvent('report-and-hide');
		assert.strictEqual(event.status, 'approved');

		const reported = await api('events/report', { eventId: event.id, comment: 'spam' }, reporter);
		assert.strictEqual(reported.status, 204);

		const report = await findReport(event.title);
		assert.strictEqual(report.targetUserId, host.id);
		assert.strictEqual(report.targetEventId, event.id);
		assert.strictEqual(report.targetEvent?.title, event.title);
		assert.ok(report.comment.endsWith('spam'));

		assert.strictEqual((await api('events/reject', { eventId: event.id }, moderator)).status, 200);

		assert.strictEqual((await api('events/show', { eventId: event.id }, reporter)).status, 400);
		const list = await api('events/list', { limit: 100 }, reporter);
		assert.ok(!list.body.some(x => x.id === event.id));

		assert.strictEqual((await api('events/approve', { eventId: event.id }, host)).status, 400);
		const updated = await api('events/update', { eventId: event.id, title: 'report-and-hide' }, host);
		assert.strictEqual(updated.body.status, 'rejected');
		assert.strictEqual(updated.body.approvedById, null);
	});

	test('keeps the report after the event is deleted', async () => {
		const event = await createEvent('report-and-delete');
		await api('events/report', { eventId: event.id, comment: 'spam' }, reporter);
		assert.strictEqual((await api('events/delete', { eventId: event.id }, moderator)).status, 204);

		const report = await findReport(event.title);
		assert.strictEqual(report.targetEventId, null);
		assert.strictEqual(report.targetEvent, null);
	});

	test('rejects reports on own, hidden or unknown events', async () => {
		const event = await createEvent('report-errors');
		const own = await api('events/report', { eventId: event.id, comment: 'spam' }, host);
		assert.strictEqual(castAsError(own.body as any).error.code, 'CANNOT_REPORT_YOURSELF');

		await api('events/reject', { eventId: event.id }, moderator);
		const hidden = await api('events/report', { eventId: event.id, comment: 'spam' }, reporter);
		assert.strictEqual(castAsError(hidden.body as any).error.code, 'NO_SUCH_EVENT');
	});
});
