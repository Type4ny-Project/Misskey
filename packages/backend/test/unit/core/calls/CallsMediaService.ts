/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { CallsMediaBindingNotFoundError } from '@/core/calls/CallsMediaBindingService.js';
import { CallsConnectionExistsError, CallsMediaAccessError, CallsMediaService } from '@/core/calls/CallsMediaService.js';
import { StaleCallsConnectionError } from '@/core/calls/CallsLiveConnectionService.js';
import { CallsRoomError } from '@/core/calls/CallsRoomService.js';
import { CloudflareRealtimeClientError } from '@/core/calls/CloudflareRealtimeClient.js';
import type { MiCallsParticipant, MiCallsRoom, MiUser } from '@/models/_.js';

const user = { id: 'user-a', host: null } as MiUser;
const room = { id: 'room-a', state: 'open', revision: 1 } as MiCallsRoom;

function createFixture(role: MiCallsParticipant['role'] = 'speaker') {
	const participant = { id: 'participant-a', roomId: room.id, userId: user.id, role, state: 'active' } as MiCallsParticipant;
	const participants = {
		findOneBy: vi.fn().mockResolvedValue(participant),
		findBy: vi.fn().mockResolvedValue([]),
	};
	const rooms = { assertCanPublish: vi.fn().mockResolvedValue(undefined), getRoom: vi.fn().mockResolvedValue(room), assertCanAccess: vi.fn().mockResolvedValue(undefined), assertCanJoin: vi.fn().mockResolvedValue(undefined), snapshot: vi.fn(), leave: vi.fn().mockResolvedValue(undefined) };
	const live = {
		get: vi.fn().mockResolvedValue(null),
		withRoomLock: vi.fn(async (_roomId: string, callback: (assertHeld: () => Promise<void>) => Promise<unknown>) => callback(async () => undefined)),
		replace: vi.fn().mockResolvedValue({ current: { participantId: participant.id, connectionId: 'connection-a', generation: 2, applicationId: 'app-a', sessionId: null }, previous: null }),
		bindSession: vi.fn().mockResolvedValue(undefined),
		assertCurrent: vi.fn().mockResolvedValue({ participantId: participant.id, connectionId: 'connection-a', generation: 2, applicationId: 'app-a', sessionId: 'session-a' }),
		clear: vi.fn().mockResolvedValue(true),
		heartbeat: vi.fn().mockResolvedValue({ participantId: participant.id, connectionId: 'connection-a', generation: 2, applicationId: 'app-a', sessionId: 'session-a' }),
		touchHost: vi.fn(),
	};
	const bindings = { getPublication: vi.fn(), createPublication: vi.fn(), markPublicationReady: vi.fn(), removePublication: vi.fn(), listRoomPublications: vi.fn().mockResolvedValue([]), listGenerationPublications: vi.fn().mockResolvedValue([]), heartbeat: vi.fn(), addSubscriptions: vi.fn(), removeSubscriptions: vi.fn(), clearSubscriptions: vi.fn().mockResolvedValue([]) };
	const provider = { createSession: vi.fn().mockResolvedValue({ sessionId: 'session-a' }), addTracks: vi.fn(), closeTracks: vi.fn(), renegotiate: vi.fn() };
	const events = { publish: vi.fn() };
	const revocation = { closeGeneration: vi.fn(), revokeLostGeneration: vi.fn() };
	const quota = { reserveSession: vi.fn(), releaseSession: vi.fn(), reserveTrack: vi.fn(), releaseTrack: vi.fn(), touch: vi.fn(), release: vi.fn() };
	const telemetry = { lifecycle: vi.fn(), cleanupFailure: vi.fn() };
	const service = new CallsMediaService(participants as never, rooms as never, live as never, bindings as never, provider as never, events as never, revocation as never, quota as never, telemetry as never);
	return { service, participant, participants, rooms, live, bindings, provider, events, revocation, quota, telemetry };
}

describe('CallsMediaService authorization boundaries', () => {
	test.each(['host', 'listener'] as const)('only the host heartbeat renews the room deadline (role: %s)', async role => {
		const fixture = createFixture(role);
		await fixture.service.heartbeat(user, room.id, 'connection-a', 2);
		if (role === 'host') expect(fixture.live.touchHost).toHaveBeenCalledWith(room.id);
		else expect(fixture.live.touchHost).not.toHaveBeenCalled();
	});

	beforeEach(() => vi.clearAllMocks());

	test('revokes existing media when a heartbeat observes access loss', async () => {
		const fixture = createFixture('listener');
		fixture.rooms.assertCanAccess.mockRejectedValue(new CallsRoomError('access-denied'));
		await expect(fixture.service.heartbeat(user, room.id, 'connection-a', 2)).rejects.toMatchObject({ code: 'access-denied' });
		expect(fixture.rooms.leave).toHaveBeenCalledWith(user, room.id, undefined, { force: true });
		expect(fixture.live.heartbeat).not.toHaveBeenCalled();
	});

	test.each(['connect', 'heartbeat'] as const)('rejects media %s when the role disallows participation', async operation => {
		const fixture = createFixture('listener');
		fixture.rooms.assertCanJoin.mockRejectedValue(new CallsRoomError('access-denied'));
		await expect(operation === 'connect'
			? fixture.service.createSession(user, { roomId: room.id, connectionId: 'connection-a', applicationId: 'app-a' })
			: fixture.service.heartbeat(user, room.id, 'connection-a', 2)).rejects.toMatchObject({ code: 'access-denied' });
		expect(fixture.rooms.leave).toHaveBeenCalledWith(user, room.id, undefined, { force: true });
		expect(fixture.provider.createSession).not.toHaveBeenCalled();
		expect(fixture.live.heartbeat).not.toHaveBeenCalled();
	});

	test.each(['removed', 'demoted', 'replaced'] as const)('closes a pending publication when its participant is %s', async change => {
		const fixture = createFixture();
		let finishProvider!: (response: { tracks: Array<{ mid: string }> }) => void;
		fixture.provider.addTracks.mockImplementation(() => new Promise(resolve => { finishProvider = resolve; }));
		const publishing = fixture.service.publish(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, mid: '0', sessionDescription: { type: 'offer', sdp: 'offer' } });
		const rejected = expect(publishing).rejects.toBeInstanceOf(change === 'replaced' ? StaleCallsConnectionError : change === 'removed' ? CallsRoomError : CallsMediaAccessError);
		await vi.waitFor(() => expect(fixture.provider.addTracks).toHaveBeenCalled());
		if (change === 'removed') fixture.participants.findOneBy.mockResolvedValue(null as never);
		if (change === 'demoted') fixture.participant.role = 'listener';
		if (change === 'replaced') fixture.live.assertCurrent.mockRejectedValue(new StaleCallsConnectionError());
		finishProvider({ tracks: [{ mid: '0' }] });
		await rejected;
		expect(fixture.provider.closeTracks).toHaveBeenCalledWith('session-a', [{ mid: '0' }], true);
		expect(fixture.bindings.createPublication).not.toHaveBeenCalled();
		expect(fixture.quota.releaseTrack).toHaveBeenCalled();
	});

	test('removes a publication registered while its generation is revoked', async () => {
		const fixture = createFixture();
		fixture.provider.addTracks.mockResolvedValue({ tracks: [{ mid: '0' }] });
		fixture.bindings.createPublication.mockImplementation(async () => {
			fixture.live.assertCurrent.mockRejectedValue(new StaleCallsConnectionError());
			return { id: 'publication-a' };
		});
		await expect(fixture.service.publish(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, mid: '0', sessionDescription: { type: 'offer', sdp: 'offer' } })).rejects.toBeInstanceOf(StaleCallsConnectionError);
		expect(fixture.provider.closeTracks).toHaveBeenCalledWith('session-a', [{ mid: '0' }], true);
		expect(fixture.bindings.removePublication).toHaveBeenCalledWith('publication-a');
	});

	test('a failed provider cleanup does not hide why a publication was rejected', async () => {
		const fixture = createFixture();
		fixture.provider.addTracks.mockResolvedValue({ tracks: [{ mid: '1' }] });
		fixture.bindings.createPublication.mockResolvedValue({ id: 'publication-a' });
		fixture.rooms.assertCanPublish.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new CallsRoomError('access-denied'));
		fixture.provider.closeTracks.mockRejectedValue(new CloudflareRealtimeClientError({ kind: 'provider-error', status: 200, providerCode: 'track_not_found', retryable: false }, 'close-tracks'));
		await expect(fixture.service.publish(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, mid: '1', mediaSource: 'camera', sessionDescription: { type: 'offer', sdp: 'offer' } })).rejects.toMatchObject({ code: 'access-denied' });
		expect(fixture.provider.closeTracks).toHaveBeenCalledWith('session-a', [{ mid: '1' }], true);
		expect(fixture.quota.releaseTrack).toHaveBeenCalledWith('app-a', 'camera-participant-a-2-1');
		expect(fixture.telemetry.cleanupFailure).toHaveBeenCalledWith(expect.objectContaining({ operation: 'publish', roomId: room.id, participantId: fixture.participant.id, generation: 2 }));
	});

	test('a failed provider cleanup does not hide why a subscription was rejected', async () => {
		const fixture = createFixture('listener');
		fixture.bindings.getPublication.mockResolvedValue({ id: 'publication-a', roomId: room.id, participantId: 'publisher', generation: 1, providerSessionId: 'publisher-session', providerTrackName: 'audio', ready: true });
		fixture.participants.findBy.mockResolvedValue([{ id: 'publisher', state: 'active', role: 'speaker' }] as never);
		fixture.live.get.mockResolvedValue({ participantId: 'publisher', connectionId: 'pub-conn', generation: 1, applicationId: 'app-a', sessionId: 'publisher-session' });
		fixture.provider.addTracks.mockResolvedValue({ tracks: [{ mid: '1', sessionId: 'publisher-session', trackName: 'audio' }] });
		fixture.live.assertCurrent.mockResolvedValueOnce({ participantId: fixture.participant.id, connectionId: 'connection-a', generation: 2, applicationId: 'app-a', sessionId: 'session-a' }).mockRejectedValueOnce(new StaleCallsConnectionError());
		fixture.provider.closeTracks.mockRejectedValue(new CloudflareRealtimeClientError({ kind: 'provider-unavailable', status: 503, retryable: true }, 'close-tracks'));
		await expect(fixture.service.subscribe(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, publicationIds: ['publication-a'] })).rejects.toBeInstanceOf(StaleCallsConnectionError);
		expect(fixture.bindings.removeSubscriptions).toHaveBeenCalledWith(fixture.participant.id, 2, 'session-a', ['1']);
		expect(fixture.bindings.clearSubscriptions).not.toHaveBeenCalled();
		expect(fixture.telemetry.cleanupFailure).toHaveBeenCalledWith(expect.objectContaining({ operation: 'subscribe' }));
	});

	test('closes a subscription completed after the listener was removed', async () => {
		const fixture = createFixture('listener');
		fixture.bindings.getPublication.mockResolvedValue({ id: 'publication-a', roomId: room.id, participantId: 'publisher', generation: 1, providerSessionId: 'publisher-session', providerTrackName: 'audio', ready: true });
		fixture.participants.findBy.mockResolvedValue([{ id: 'publisher', state: 'active', role: 'speaker' }] as never);
		fixture.live.get.mockResolvedValue({ participantId: 'publisher', connectionId: 'pub-conn', generation: 1, applicationId: 'app-a', sessionId: 'publisher-session' });
		fixture.provider.addTracks.mockImplementation(async () => {
			fixture.participants.findOneBy.mockResolvedValue(null as never);
			return { tracks: [{ mid: '1', sessionId: 'publisher-session', trackName: 'audio' }] };
		});
		await expect(fixture.service.subscribe(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, publicationIds: ['publication-a'] })).rejects.toMatchObject({ code: 'participant-not-found' });
		expect(fixture.provider.closeTracks).toHaveBeenCalledWith('session-a', [{ mid: '1' }], true);
		expect(fixture.bindings.removeSubscriptions).toHaveBeenCalledWith(fixture.participant.id, 2, 'session-a', ['1']);
	});

	test('skips vanished, demoted, or stale-generation publications without failing remaining subscriptions in the batch', async () => {
		const fixture = createFixture('listener');
		fixture.bindings.getPublication.mockImplementation(async (id: string) => {
			if (id === 'vanished') throw new CallsMediaBindingNotFoundError();
			if (id === 'demoted') return { id: 'demoted', roomId: room.id, participantId: 'listener-b', generation: 1, providerSessionId: 'session-b', providerTrackName: 'audio-b', mediaKind: 'audio', ready: true };
			if (id === 'stale') return { id: 'stale', roomId: room.id, participantId: 'speaker-c', generation: 1, providerSessionId: 'session-old', providerTrackName: 'audio-old', mediaKind: 'audio', ready: true };
			return { id: 'active-pub', roomId: room.id, participantId: 'speaker-c', generation: 2, providerSessionId: 'session-c', providerTrackName: 'audio-c', mediaKind: 'audio', ready: true };
		});
		fixture.participants.findBy.mockResolvedValue([
			{ id: 'listener-b', state: 'active', role: 'listener' },
			{ id: 'speaker-c', state: 'active', role: 'speaker' },
		] as never);
		fixture.live.get.mockImplementation(async (id: string) => id === 'speaker-c' ? { participantId: 'speaker-c', connectionId: 'conn-c', generation: 2, applicationId: 'app-a', sessionId: 'session-c' } : null);
		fixture.provider.addTracks.mockResolvedValue({ tracks: [{ mid: '3', sessionId: 'session-c', trackName: 'audio-c' }] });
		const result = await fixture.service.subscribe(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, publicationIds: ['vanished', 'demoted', 'stale', 'active-pub'] });
		expect(result.subscriptions).toEqual([{ publicationId: 'active-pub', mid: '3' }]);
		expect(fixture.provider.addTracks).toHaveBeenCalledWith('session-a', [expect.objectContaining({ sessionId: 'session-c', trackName: 'audio-c' })]);
	});

	test.each(['microphone', 'camera', 'screen'] as const)('denied %s permission stops publication before provider access', async mediaSource => {
		const fixture = createFixture();
		fixture.rooms.assertCanPublish.mockRejectedValue(new CallsRoomError('access-denied'));
		await expect(fixture.service.publish(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, mid: '0', mediaSource, sessionDescription: { type: 'offer', sdp: 'offer' } })).rejects.toMatchObject({ code: 'access-denied' });
		expect(fixture.rooms.assertCanPublish).toHaveBeenCalledWith(user, mediaSource);
		expect(fixture.provider.addTracks).not.toHaveBeenCalled();
		expect(fixture.quota.reserveTrack).not.toHaveBeenCalled();
	});

	test('listener cannot publish and never reaches the provider', async () => {
		const fixture = createFixture('listener');
		await expect(fixture.service.publish(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, mid: '0', sessionDescription: { type: 'offer', sdp: 'offer' } })).rejects.toBeInstanceOf(CallsMediaAccessError);
		expect(fixture.live.assertCurrent).not.toHaveBeenCalled();
		expect(fixture.provider.addTracks).not.toHaveBeenCalled();
	});

	test.each(['microphone', 'camera', 'screen'] as const)('publishes %s with its media kind, source and separate quota', async mediaSource => {
		const fixture = createFixture();
		fixture.provider.addTracks.mockResolvedValue({ tracks: [{ mid: '1' }] });
		fixture.bindings.createPublication.mockResolvedValue({ id: 'public-id' });
		await fixture.service.publish(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, mid: '1', mediaSource, sessionDescription: { type: 'offer', sdp: 'offer' } });
		const mediaKind = mediaSource === 'microphone' ? 'audio' : 'video';
		expect(fixture.provider.addTracks).toHaveBeenCalledWith('session-a', [expect.objectContaining({ kind: mediaKind, trackName: `${mediaSource}-participant-a-2-1` })], expect.anything());
		expect(fixture.bindings.createPublication).toHaveBeenCalledWith(expect.objectContaining({ mediaKind, mediaSource }));
		expect(fixture.quota.reserveTrack).toHaveBeenCalledWith('app-a', `${mediaSource}-participant-a-2-1`);
	});

	test('publishes screen audio linked to the current owned screen video', async () => {
		const fixture = createFixture();
		fixture.bindings.getPublication.mockResolvedValue({ id: 'screen-a', roomId: room.id, participantId: 'participant-a', connectionId: 'connection-a', generation: 2, mediaKind: 'video', mediaSource: 'screen' });
		fixture.provider.addTracks.mockResolvedValue({ tracks: [{ mid: '2' }] });
		fixture.bindings.createPublication.mockResolvedValue({ id: 'screen-audio' });
		await fixture.service.publish(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, mid: '2', mediaSource: 'screen', screenPublicationId: 'screen-a', sessionDescription: { type: 'offer', sdp: 'sdp' } });
		expect(fixture.provider.addTracks).toHaveBeenCalledWith('session-a', [expect.objectContaining({ kind: 'audio' })], expect.anything());
		expect(fixture.bindings.createPublication).toHaveBeenCalledWith(expect.objectContaining({ mediaKind: 'audio', mediaSource: 'screen', screenPublicationId: 'screen-a' }));
	});

	test.each([{ participantId: 'participant-b' }, { roomId: 'room-b' }, { generation: 1 }, { mediaSource: 'camera' }])('rejects attaching screen audio to a foreign or stale publication: %s', async invalid => {
		const fixture = createFixture();
		fixture.bindings.getPublication.mockResolvedValue({ roomId: room.id, participantId: 'participant-a', connectionId: 'connection-a', generation: 2, mediaKind: 'video', mediaSource: 'screen', ...invalid });
		await expect(fixture.service.publish(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, mid: '2', mediaSource: 'screen', screenPublicationId: 'screen-a', sessionDescription: { type: 'offer', sdp: 'sdp' } })).rejects.toBeInstanceOf(CallsMediaAccessError);
		expect(fixture.provider.addTracks).not.toHaveBeenCalled();
	});

	test('maps subscription mids to public IDs even when provider results are reordered', async () => {
		const fixture = createFixture('listener');
		const publications = [
			{ id: 'audio-id', roomId: room.id, participantId: 'publisher', generation: 1, providerSessionId: 'private-session', providerTrackName: 'private-audio', mediaKind: 'audio', ready: true },
			{ id: 'screen-id', roomId: room.id, participantId: 'publisher', generation: 1, providerSessionId: 'private-session', providerTrackName: 'private-screen', mediaKind: 'video', ready: true },
		];
		fixture.bindings.getPublication.mockImplementation(async id => publications.find(publication => publication.id === id));
		fixture.participants.findBy.mockResolvedValue([{ id: 'publisher', state: 'active', role: 'speaker' }] as never);
		fixture.live.get.mockResolvedValue({ participantId: 'publisher', connectionId: 'pub-conn', generation: 1, applicationId: 'app-a', sessionId: 'private-session' });
		fixture.provider.addTracks.mockResolvedValue({ tracks: [
			{ sessionId: 'private-session', trackName: 'private-screen', mid: '2' },
			{ sessionId: 'private-session', trackName: 'private-audio', mid: '1' },
		] });
		const result = await fixture.service.subscribe(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, publicationIds: ['audio-id', 'screen-id'] });
		expect(result.subscriptions).toEqual([{ publicationId: 'screen-id', mid: '2' }, { publicationId: 'audio-id', mid: '1' }]);
		expect(fixture.provider.addTracks).toHaveBeenCalledWith('session-a', [expect.objectContaining({ kind: 'audio' }), expect.objectContaining({ kind: 'video' })]);
	});

	test('cross-room publication cannot be subscribed', async () => {
		const fixture = createFixture();
		fixture.bindings.getPublication.mockResolvedValue({ id: 'publication-a', roomId: 'room-b', participantId: 'participant-b' });
		await expect(fixture.service.subscribe(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, publicationIds: ['publication-a'] })).rejects.toBeInstanceOf(CallsMediaAccessError);
		expect(fixture.provider.addTracks).not.toHaveBeenCalled();
	});

	test('provider session failure clears the newly installed generation and releases quota', async () => {
		const fixture = createFixture();
		fixture.provider.createSession.mockRejectedValue(new Error('provider unavailable'));
		await expect(fixture.service.createSession(user, { roomId: room.id, connectionId: 'connection-a', applicationId: 'app-a' })).rejects.toThrow('provider unavailable');
		expect(fixture.live.clear).toHaveBeenCalledWith('participant-a', 'connection-a', 2);
		expect(fixture.quota.releaseSession).toHaveBeenCalledWith('app-a', 'participant-a');
	});

	test('publication close enforces participant and generation ownership', async () => {
		const fixture = createFixture();
		fixture.bindings.getPublication.mockResolvedValue({ id: 'publication-a', roomId: room.id, participantId: 'participant-b', generation: 2 });
		await expect(fixture.service.closePublication(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, publicationId: 'publication-a' })).rejects.toBeInstanceOf(CallsMediaAccessError);
		expect(fixture.provider.closeTracks).not.toHaveBeenCalled();
	});

	test('heartbeat turns lost Redis live state into a targeted generation reset', async () => {
		const fixture = createFixture();
		fixture.live.heartbeat.mockRejectedValue(new StaleCallsConnectionError());
		await expect(fixture.service.heartbeat(user, room.id, 'connection-a', 7)).rejects.toBeInstanceOf(StaleCallsConnectionError);
		expect(fixture.revocation.revokeLostGeneration).toHaveBeenCalledWith(fixture.participant, 7, room.revision, 'connection-a');
		expect(fixture.bindings.heartbeat).not.toHaveBeenCalled();
	});

	test('heartbeat keeps the current participant publications alive without contending on the room lock', async () => {
		const fixture = createFixture('host');
		fixture.bindings.listGenerationPublications.mockResolvedValue([{ providerTrackName: 'mic-track' }]);
		await fixture.service.heartbeat(user, room.id, 'connection-a', 2);
		expect(fixture.live.withRoomLock).not.toHaveBeenCalled();
		expect(fixture.bindings.heartbeat).toHaveBeenCalledWith(room.id, fixture.participant.id, 2);
		expect(fixture.bindings.listGenerationPublications).toHaveBeenCalledWith(fixture.participant.id, 2);
		expect(fixture.bindings.listRoomPublications).not.toHaveBeenCalled();
		expect(fixture.quota.touch).toHaveBeenCalledWith('app-a', fixture.participant.id, ['mic-track']);
	});

	test('a new device replaces only the previous connection', async () => {
		const fixture = createFixture();
		fixture.live.get.mockResolvedValue({ connectionId: 'old-device', generation: 1 });
		fixture.live.replace.mockResolvedValue({ current: { participantId: fixture.participant.id, connectionId: 'connection-a', generation: 2, applicationId: 'app-a', sessionId: null }, previous: { connectionId: 'old-device', generation: 1, applicationId: 'app-a' } } as never);
		await fixture.service.createSession(user, { roomId: room.id, connectionId: 'connection-a', applicationId: 'app-a', replaceExisting: true });
		expect(fixture.events.publish).toHaveBeenCalledWith(room.id, room.revision, 'revoked', { participantId: fixture.participant.id, reason: 'replaced', connectionId: 'old-device', generation: 1 });
		expect(fixture.revocation.closeGeneration).toHaveBeenCalledWith(fixture.participant.id, 1);
		expect(fixture.live.bindSession).toHaveBeenCalledWith(fixture.participant.id, 'connection-a', 2, 'session-a');
	});

	test('joining from another device requires confirmation before touching the existing connection', async () => {
		const fixture = createFixture();
		fixture.live.get.mockResolvedValue({ connectionId: 'old-device', generation: 1 });
		await expect(fixture.service.createSession(user, { roomId: room.id, connectionId: 'new-device', applicationId: 'app-a' })).rejects.toBeInstanceOf(CallsConnectionExistsError);
		expect(fixture.live.replace).not.toHaveBeenCalled();
		expect(fixture.revocation.closeGeneration).not.toHaveBeenCalled();
		expect(fixture.provider.createSession).not.toHaveBeenCalled();
		expect(fixture.quota.reserveSession).not.toHaveBeenCalled();
	});

	test('an old device cannot recover over the new connection or release its quota', async () => {
		const fixture = createFixture();
		fixture.live.get.mockResolvedValue({ connectionId: 'new-device', generation: 3 });
		await expect(fixture.service.createSession(user, { roomId: room.id, connectionId: 'old-device', applicationId: 'app-a', expectedGeneration: 2 })).rejects.toBeInstanceOf(StaleCallsConnectionError);
		expect(fixture.live.replace).not.toHaveBeenCalled();
		expect(fixture.quota.reserveSession).not.toHaveBeenCalled();
		expect(fixture.quota.releaseSession).not.toHaveBeenCalled();
	});

	test('an old heartbeat targets the old device without revoking the new credentials', async () => {
		const fixture = createFixture();
		fixture.live.heartbeat.mockRejectedValue(new StaleCallsConnectionError());
		fixture.live.get.mockResolvedValue({ connectionId: 'new-device', generation: 3 });
		await expect(fixture.service.heartbeat(user, room.id, 'old-device', 2)).rejects.toBeInstanceOf(StaleCallsConnectionError);
		expect(fixture.live.withRoomLock).toHaveBeenCalledWith(room.id, expect.any(Function));
		expect(fixture.events.publish).toHaveBeenCalledWith(room.id, room.revision, 'revoked', { participantId: fixture.participant.id, reason: 'replaced', connectionId: 'old-device', generation: 2 });
		expect(fixture.revocation.revokeLostGeneration).not.toHaveBeenCalled();
	});

	test.each([null, { connectionId: 'connection-a', generation: 1 }])('allows recovery when the live connection is missing or still belongs to this device: %j', async current => {
		const fixture = createFixture();
		fixture.live.get.mockResolvedValue(current);
		await fixture.service.createSession(user, { roomId: room.id, connectionId: 'connection-a', applicationId: 'app-a', expectedGeneration: 1 });
		expect(fixture.live.bindSession).toHaveBeenCalledWith(fixture.participant.id, 'connection-a', 2, 'session-a');
	});

	test('withholds track broadcast and remote visibility until publication is activated', async () => {
		const fixture = createFixture('speaker');
		const unreadyBinding = { id: 'pub-1', roomId: room.id, participantId: 'participant-a', connectionId: 'connection-a', generation: 2, applicationId: 'app-a', providerSessionId: 'session-a', providerTrackName: 'microphone-participant-a-2-0', providerMid: '0', mediaKind: 'audio' as const, mediaSource: 'microphone' as const, ready: false };
		fixture.provider.addTracks.mockResolvedValue({ tracks: [{ mid: '0' }] });
		fixture.bindings.createPublication.mockResolvedValue(unreadyBinding);

		await fixture.service.publish(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, mid: '0', sessionDescription: { type: 'offer', sdp: 'offer' } });
		expect(fixture.bindings.createPublication).toHaveBeenCalledWith(expect.objectContaining({ ready: false }));
		expect(fixture.events.publish).not.toHaveBeenCalled();

		// Unready publication is hidden from other participants during subscribe.
		fixture.bindings.getPublication.mockResolvedValue(unreadyBinding);
		fixture.participants.findBy.mockResolvedValue([fixture.participant] as never);
		fixture.live.get.mockResolvedValue({ participantId: 'participant-a', connectionId: 'connection-a', generation: 2, applicationId: 'app-a', sessionId: 'session-a' });
		const subBefore = await fixture.service.subscribe(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, publicationIds: ['pub-1'] });
		expect(subBefore.subscriptions).toEqual([]);

		// Activating marks it ready and emits the track event once.
		fixture.bindings.markPublicationReady.mockResolvedValueOnce({ ...unreadyBinding, ready: true }).mockResolvedValueOnce(null);
		await fixture.service.activatePublication(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, publicationId: 'pub-1' });
		await fixture.service.activatePublication(user, { roomId: room.id, connectionId: 'connection-a', generation: 2, publicationId: 'pub-1' });
		expect(fixture.events.publish).toHaveBeenCalledExactlyOnceWith(room.id, room.revision, 'track', {
			participantId: 'participant-a', publicationId: 'pub-1', available: true, mediaKind: 'audio', mediaSource: 'microphone',
		});
	});
});
