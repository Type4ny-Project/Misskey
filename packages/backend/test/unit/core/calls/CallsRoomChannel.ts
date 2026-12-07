/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test, vi } from 'vitest';
import { CallsRoomError } from '@/core/calls/CallsRoomService.js';
import { CallsRoomChannel } from '@/server/api/stream/channels/calls-room.js';

test('leaves the room and revokes media when a stream event detects lost access', async () => {
	const subscriber = { on: vi.fn(), off: vi.fn() };
	const user = { id: 'user-a' };
	const connection = { user, subscriber, sendMessageToWs: vi.fn() };
	const rooms = { getRoom: vi.fn().mockResolvedValue({ revision: 1 }), assertCanAccess: vi.fn().mockResolvedValue(undefined), leave: vi.fn().mockResolvedValue(undefined) };
	const participants = { findOneBy: vi.fn() };
	const entity = { packParticipants: vi.fn() };
	const channel = new CallsRoomChannel({ id: 'channel-a', connection } as never, rooms as never, {} as never, participants as never, entity as never, { isReady: async () => true } as never);
	expect(await channel.init({ roomId: 'room-a' })).toBe(true);
	rooms.assertCanAccess.mockRejectedValue(new CallsRoomError('access-denied'));
	const handler = subscriber.on.mock.calls[0][1];
	await handler({ type: 'participant', body: { sequence: 1, roomRevision: 1, participantId: 'participant-a', action: 'joined' } });
	expect(rooms.leave).toHaveBeenCalledWith(user, 'room-a', undefined, { force: true });
	expect(participants.findOneBy).not.toHaveBeenCalled();
	expect(entity.packParticipants).not.toHaveBeenCalled();
	expect(subscriber.off.mock.invocationCallOrder[0]).toBeLessThan(rooms.leave.mock.invocationCallOrder[0]);
	expect(connection.sendMessageToWs).toHaveBeenCalledWith('channel', expect.objectContaining({ type: 'revoked' }));
});

test.each(['joined', 'updated'] as const)('includes user data when a participant is %s', async action => {
	const subscriber = { on: vi.fn(), off: vi.fn() };
	const user = { id: 'user-a' };
	const connection = { user, subscriber, sendMessageToWs: vi.fn() };
	const rooms = { getRoom: vi.fn().mockResolvedValue({ revision: 1, moderatorUserIds: ['moderator-a'] }), assertCanAccess: vi.fn().mockResolvedValue(undefined), leave: vi.fn() };
	const participant = { id: 'participant-a', roomId: 'room-a', userId: 'user-b' };
	const packedParticipant = { id: 'participant-a', user: { id: 'user-b', avatarUrl: 'avatar' } };
	const participants = { findOneBy: vi.fn().mockResolvedValue(participant) };
	const entity = { packParticipants: vi.fn().mockResolvedValue([packedParticipant]) };
	const channel = new CallsRoomChannel({ id: 'channel-a', connection } as never, rooms as never, {} as never, participants as never, entity as never, { isReady: async () => true } as never);
	expect(await channel.init({ roomId: 'room-a' })).toBe(true);
	const handler = subscriber.on.mock.calls[0][1];
	const body = { sequence: 1, roomRevision: 1, occurredAt: new Date().toISOString(), participantId: 'participant-a', action };
	await handler({ type: 'participant', body });
	expect(participants.findOneBy).toHaveBeenCalledWith({ id: 'participant-a', roomId: 'room-a' });
	expect(entity.packParticipants).toHaveBeenCalledWith([participant], user);
	const expectedBody = action === 'updated' ? { ...body, participant: packedParticipant, moderatorUserIds: ['moderator-a'] } : { ...body, participant: packedParticipant };
	expect(connection.sendMessageToWs).toHaveBeenCalledWith('channel', expect.objectContaining({ type: 'participant', body: expectedBody }));
});

test.each(['left', 'removed'] as const)('does not load user data when a participant is %s', async action => {
	const subscriber = { on: vi.fn(), off: vi.fn() };
	const user = { id: 'user-a' };
	const connection = { user, subscriber, sendMessageToWs: vi.fn() };
	const rooms = { getRoom: vi.fn().mockResolvedValue({ revision: 1 }), assertCanAccess: vi.fn().mockResolvedValue(undefined) };
	const participants = { findOneBy: vi.fn() };
	const entity = { packParticipants: vi.fn() };
	const channel = new CallsRoomChannel({ id: 'channel-a', connection } as never, rooms as never, {} as never, participants as never, entity as never, { isReady: async () => true } as never);
	expect(await channel.init({ roomId: 'room-a' })).toBe(true);
	const handler = subscriber.on.mock.calls[0][1];
	const body = { sequence: 1, roomRevision: 1, occurredAt: new Date().toISOString(), participantId: 'participant-a', action };
	await handler({ type: 'participant', body });
	expect(participants.findOneBy).not.toHaveBeenCalled();
	expect(entity.packParticipants).not.toHaveBeenCalled();
	expect(connection.sendMessageToWs).toHaveBeenCalledWith('channel', expect.objectContaining({ type: 'participant', body }));
});

test.each(['joined', 'updated'] as const)('does not expose a connecting participant on %s', async action => {
	const subscriber = { on: vi.fn(), off: vi.fn() };
	const connection = { user: { id: 'user-a' }, subscriber, sendMessageToWs: vi.fn() };
	const rooms = { getRoom: vi.fn().mockResolvedValue({ revision: 1 }), assertCanAccess: vi.fn().mockResolvedValue(undefined) };
	const participants = { findOneBy: vi.fn().mockResolvedValue({ id: 'participant-a' }) };
	const entity = { packParticipants: vi.fn() };
	const channel = new CallsRoomChannel({ id: 'channel-a', connection } as never, rooms as never, {} as never, participants as never, entity as never, { isReady: async () => false } as never);
	await channel.init({ roomId: 'room-a' });
	const body = { sequence: 1, roomRevision: 1, participantId: 'participant-a', action };
	await subscriber.on.mock.calls[0][1]({ type: 'participant', body });
	expect(entity.packParticipants).not.toHaveBeenCalled();
	expect(connection.sendMessageToWs).toHaveBeenCalledWith('channel', expect.objectContaining({ type: 'participant', body }));
});

test.each([false, true])('ready requires Calls write permission (permitted: %s)', async permitted => {
	const user = { id: 'user-a' };
	const connection = { user, subscriber: { on: vi.fn() }, token: { permission: permitted ? ['read:calls', 'write:calls'] : ['read:calls'] } };
	const rooms = { getRoom: vi.fn().mockResolvedValue({ revision: 1 }), assertCanAccess: vi.fn().mockResolvedValue(undefined), confirmReady: vi.fn().mockResolvedValue(undefined) };
	const channel = new CallsRoomChannel({ id: 'channel-a', connection } as never, rooms as never, {} as never, {} as never, {} as never, {} as never);
	await channel.init({ roomId: 'room-a' });
	const identity = { connectionId: 'device-a', generation: 1 };
	channel.onMessage('ready', identity);
	if (permitted) expect(rooms.confirmReady).toHaveBeenCalledWith(user, 'room-a', identity);
	else expect(rooms.confirmReady).not.toHaveBeenCalled();
});

test('caches access checks for high-frequency speaking events and revalidates after the TTL expires', async () => {
	vi.useFakeTimers();
	try {
		const subscriber = { on: vi.fn(), off: vi.fn() };
		const user = { id: 'user-a' };
		const connection = { user, subscriber, sendMessageToWs: vi.fn() };
		const rooms = { getRoom: vi.fn().mockResolvedValue({ revision: 1 }), assertCanAccess: vi.fn().mockResolvedValue(undefined), leave: vi.fn().mockResolvedValue(undefined) };
		const channel = new CallsRoomChannel({ id: 'channel-a', connection } as never, rooms as never, {} as never, {} as never, {} as never, { isReady: async () => true } as never);
		expect(await channel.init({ roomId: 'room-a' })).toBe(true);
		expect(rooms.getRoom).toHaveBeenCalledTimes(1);
		const handler = subscriber.on.mock.calls[0][1];

		await handler({ type: 'speaking', body: { sequence: 1, roomRevision: 1, participantIds: ['p1'] } });
		await handler({ type: 'speaking', body: { sequence: 2, roomRevision: 1, participantIds: [] } });
		expect(rooms.getRoom).toHaveBeenCalledTimes(1);
		expect(connection.sendMessageToWs).toHaveBeenCalledTimes(2);

		vi.advanceTimersByTime(10_000);
		rooms.assertCanAccess.mockRejectedValue(new CallsRoomError('access-denied'));
		await handler({ type: 'speaking', body: { sequence: 3, roomRevision: 1, participantIds: ['p1'] } });
		expect(rooms.getRoom).toHaveBeenCalledTimes(2);
		expect(rooms.leave).toHaveBeenCalledWith(user, 'room-a', undefined, { force: true });
		expect(connection.sendMessageToWs).toHaveBeenLastCalledWith('channel', expect.objectContaining({ type: 'revoked' }));
	} finally {
		vi.useRealTimers();
	}
});
