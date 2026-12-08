/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { CallsParticipantsRepository, MiCallsParticipant, MiUser } from '@/models/_.js';
import type { CloudflareRealtimeSessionDescription, CloudflareRealtimeTracksResponse } from './CloudflareRealtimeProviderContract.js';
import { CallsLiveConnectionService, StaleCallsConnectionError, type CallsLiveConnection } from './CallsLiveConnectionService.js';
import { CallsMediaBindingNotFoundError, CallsMediaBindingService, type CallsPublicationBinding } from './CallsMediaBindingService.js';
import { CallsFeatureDisabledError, CallsRoomError, CallsRoomService } from './CallsRoomService.js';
import { CloudflareRealtimeClient } from './CloudflareRealtimeClient.js';
import { CallsEventService } from './CallsEventService.js';
import { CallsMediaRevocationService } from './CallsMediaRevocationService.js';
import { CallsApplicationQuotaService } from './CallsApplicationQuotaService.js';
import { CallsTelemetryService } from './CallsTelemetryService.js';

export class CallsMediaAccessError extends Error {}
export class CallsConnectionExistsError extends Error {}

@Injectable()
export class CallsMediaService {
	constructor(
		@Inject(DI.callsParticipantsRepository)
		private participantsRepository: CallsParticipantsRepository,
		private roomService: CallsRoomService,
		private liveConnectionService: CallsLiveConnectionService,
		private bindingService: CallsMediaBindingService,
		private provider: CloudflareRealtimeClient,
		private eventService: CallsEventService,
		private revocationService: CallsMediaRevocationService,
		private quotaService: CallsApplicationQuotaService,
		private telemetry: CallsTelemetryService,
	) {}

	public async createSession(user: MiUser, input: {
		roomId: string;
		connectionId: string;
		applicationId: string;
		expectedGeneration?: number;
		replaceExisting?: boolean;
		sessionDescription?: CloudflareRealtimeSessionDescription;
	}): Promise<{ participantId: string; generation: number; canPublish: boolean; sessionDescription?: CloudflareRealtimeSessionDescription }> {
		let locked: { participant: MiCallsParticipant; replacement: Awaited<ReturnType<CallsLiveConnectionService['replace']>> };
		let reservedParticipantId: string | null = null;
		try {
			locked = await this.liveConnectionService.withRoomLock(input.roomId, async (assertLockHeld) => {
				const lockedParticipant = await this.authorizeParticipant(user, input.roomId);
				const current = await this.liveConnectionService.get(lockedParticipant.id);
				if (input.expectedGeneration != null) {
					if (current != null && (current.connectionId !== input.connectionId || current.generation !== input.expectedGeneration)) throw new StaleCallsConnectionError();
				} else if (current != null && current.connectionId !== input.connectionId && !input.replaceExisting) {
					throw new CallsConnectionExistsError();
				}
				await assertLockHeld();
				await this.quotaService.reserveSession(input.applicationId, lockedParticipant.id);
				reservedParticipantId = lockedParticipant.id;
				const replacement = await this.liveConnectionService.replace(lockedParticipant.id, input.connectionId, input.applicationId);
				if (lockedParticipant.role === 'host') await this.liveConnectionService.touchHost(input.roomId);
				return {
					participant: lockedParticipant,
					replacement,
				};
			});
		} catch (error) {
			if (reservedParticipantId != null) await this.quotaService.releaseSession(input.applicationId, reservedParticipantId);
			throw error;
		}
		const { participant, replacement } = locked;
		const createdGeneration: { connectionId: string; generation: number } = replacement.current;
		try {
			if (replacement.previous != null) {
				if (replacement.previous.connectionId !== input.connectionId) {
					const room = await this.roomService.getRoom(input.roomId);
					await this.eventService.publish(input.roomId, room.revision, 'revoked', { participantId: participant.id, reason: 'replaced', connectionId: replacement.previous.connectionId, generation: replacement.previous.generation });
				}
				await this.revocationService.closeGeneration(participant.id, replacement.previous.generation);
				if (replacement.previous.applicationId !== input.applicationId) await this.quotaService.release(replacement.previous.applicationId, participant.id);
			}
			const response = await this.provider.createSession(input.sessionDescription);
			await this.liveConnectionService.bindSession(participant.id, input.connectionId, replacement.current.generation, response.sessionId);
			this.telemetry.lifecycle({ action: 'media-session-created', roomId: input.roomId, participantId: participant.id, generation: replacement.current.generation, applicationId: input.applicationId });
			return { participantId: participant.id, generation: replacement.current.generation, canPublish: participant.role !== 'listener', sessionDescription: response.sessionDescription };
		} catch (error) {
			await this.liveConnectionService.clear(participant.id, createdGeneration.connectionId, createdGeneration.generation);
			await this.quotaService.releaseSession(input.applicationId, participant.id);
			throw error;
		}
	}

	public async publish(user: MiUser, input: {
		roomId: string;
		connectionId: string;
		generation: number;
		mid: string;
		mediaSource?: 'microphone' | 'camera' | 'screen';
		screenPublicationId?: string;
		sessionDescription: CloudflareRealtimeSessionDescription;
	}): Promise<{ publicationId: string; negotiation: CloudflareRealtimeTracksResponse }> {
		const mediaSource = input.mediaSource ?? 'microphone';
		const { participant, connection } = await this.assertPublishAuthorized(user, input.roomId, input.connectionId, input.generation, mediaSource);
		if (connection.sessionId == null) throw new CallsMediaAccessError();
		if (input.screenPublicationId != null) {
			const screen = await this.bindingService.getPublication(input.screenPublicationId);
			if (mediaSource !== 'screen' || screen.roomId !== input.roomId || screen.participantId !== participant.id || screen.connectionId !== input.connectionId || screen.generation !== input.generation || screen.mediaKind !== 'video' || screen.mediaSource !== 'screen') throw new CallsMediaAccessError();
		}
		const mediaKind = mediaSource === 'microphone' || input.screenPublicationId != null ? 'audio' : 'video';
		const trackName = `${mediaSource}-${participant.id}-${input.generation}-${input.mid}`;
		await this.quotaService.reserveTrack(connection.applicationId, trackName);
		let providerMid: string | null = null;
		let publication: CallsPublicationBinding | null = null;
		try {
			const response = await this.provider.addTracks(connection.sessionId, [{ location: 'local', mid: input.mid, trackName, kind: mediaKind }], input.sessionDescription);
			const track = response.tracks?.[0];
			if (track?.errorCode != null) throw new CallsMediaAccessError();
			providerMid = track?.mid ?? input.mid;
			await this.assertPublishAuthorized(user, input.roomId, input.connectionId, input.generation, mediaSource);
			publication = await this.bindingService.createPublication({
				roomId: input.roomId,
				participantId: participant.id,
				connectionId: input.connectionId,
				generation: input.generation,
				applicationId: connection.applicationId,
				providerSessionId: connection.sessionId,
				providerTrackName: track?.trackName ?? trackName,
				providerMid: track?.mid ?? input.mid,
				mediaKind, mediaSource, screenPublicationId: input.screenPublicationId,
				ready: false,
			});
			await this.liveConnectionService.assertCurrent(participant.id, input.connectionId, input.generation);
			return { publicationId: publication.id, negotiation: response };
		} catch (error) {
			// A failed cleanup must not replace the reason the publication was rejected.
			const sessionId = connection.sessionId;
			const scope = { operation: 'publish', roomId: input.roomId, participantId: participant.id, generation: input.generation };
			const closingMid = providerMid;
			const createdPublication = publication;
			if (closingMid != null) await this.cleanUp(scope, () => this.provider.closeTracks(sessionId, [{ mid: closingMid }], true));
			if (createdPublication != null) await this.cleanUp(scope, () => this.bindingService.removePublication(createdPublication.id));
			await this.cleanUp(scope, () => this.quotaService.releaseTrack(connection.applicationId, trackName));
			throw error;
		}
	}

	public async activatePublication(user: MiUser, input: { roomId: string; connectionId: string; generation: number; publicationId: string }): Promise<void> {
		const participant = await this.authorizeParticipant(user, input.roomId);
		if (participant.role === 'listener') throw new CallsMediaAccessError();
		const connection = await this.liveConnectionService.assertCurrent(participant.id, input.connectionId, input.generation);
		const binding = await this.bindingService.getPublication(input.publicationId);
		if (binding.roomId !== input.roomId || binding.participantId !== participant.id || binding.generation !== input.generation) throw new CallsMediaAccessError();
		await this.roomService.assertCanPublish(user, binding.mediaSource ?? 'microphone');
		const room = await this.roomService.getRoom(input.roomId);
		const activated = await this.bindingService.markPublicationReady(binding.id);
		if (activated == null) return;
		await this.eventService.publish(input.roomId, room.revision, 'track', {
			participantId: participant.id,
			publicationId: activated.id,
			available: true,
			mediaKind: activated.mediaKind,
			mediaSource: activated.mediaSource ?? 'microphone',
		});
		this.telemetry.lifecycle({ action: 'track-published', roomId: input.roomId, participantId: participant.id, generation: input.generation, applicationId: connection.applicationId });
	}

	public async subscribe(user: MiUser, input: {
		roomId: string;
		connectionId: string;
		generation: number;
		publicationIds: string[];
	}): Promise<CloudflareRealtimeTracksResponse & { subscriptions: Array<{ publicationId: string; mid: string }> }> {
		const participant = await this.authorizeParticipant(user, input.roomId);
		const connection = await this.liveConnectionService.assertCurrent(participant.id, input.connectionId, input.generation);
		if (connection.sessionId == null) throw new CallsMediaAccessError();
		await this.quotaService.touch(connection.applicationId, participant.id);
		const resolved = await Promise.all(input.publicationIds.map(async id => {
			try {
				return await this.bindingService.getPublication(id);
			} catch (error) {
				if (error instanceof CallsMediaBindingNotFoundError) return null;
				throw error;
			}
		}));
		const existing = resolved.filter((binding): binding is CallsPublicationBinding => binding != null);
		if (existing.some(binding => binding.roomId !== input.roomId)) throw new CallsMediaAccessError();
		if (existing.length === 0) return { requiresImmediateRenegotiation: false, tracks: [], subscriptions: [] };
		const publishers = await this.participantsRepository.findBy({ id: In(existing.map(binding => binding.participantId)) });
		const authorizedIds = new Set(publishers.filter(publisher => publisher.state === 'active' && publisher.role !== 'listener').map(publisher => publisher.id));
		const publisherIds = [...new Set(existing.filter(binding => authorizedIds.has(binding.participantId)).map(binding => binding.participantId))];
		const liveByPublisher = new Map(await Promise.all(publisherIds.map(async id => [id, await this.liveConnectionService.get(id)] as const)));
		const publications = existing.filter(binding => {
			if (!binding.ready || !authorizedIds.has(binding.participantId)) return false;
			const live = liveByPublisher.get(binding.participantId);
			return live != null && live.generation === binding.generation;
		});
		if (publications.length === 0) return { requiresImmediateRenegotiation: false, tracks: [], subscriptions: [] };
		const response = await this.provider.addTracks(connection.sessionId, publications.map(binding => ({
			location: 'remote' as const,
			sessionId: binding.providerSessionId,
			trackName: binding.providerTrackName,
			kind: binding.mediaKind,
		})));
		const mids = (response.tracks ?? []).flatMap(track => track.mid == null || track.errorCode != null ? [] : [track.mid]);
		try {
			await this.bindingService.addSubscriptions(participant.id, input.generation, connection.sessionId, mids);
			await this.authorizeParticipant(user, input.roomId);
			await this.liveConnectionService.assertCurrent(participant.id, input.connectionId, input.generation);
		} catch (error) {
			const sessionId = connection.sessionId;
			const scope = { operation: 'subscribe', roomId: input.roomId, participantId: participant.id, generation: input.generation };
			if (mids.length > 0) await this.cleanUp(scope, () => this.provider.closeTracks(sessionId, mids.map(mid => ({ mid })), true));
			if (mids.length > 0) await this.cleanUp(scope, () => this.bindingService.removeSubscriptions(participant.id, input.generation, sessionId, mids));
			throw error;
		}
		const subscriptions = (response.tracks ?? []).flatMap(track => {
			const publication = publications.find(binding => binding.providerTrackName === track.trackName && binding.providerSessionId === track.sessionId);
			return publication == null || track.mid == null || track.errorCode != null ? [] : [{ publicationId: publication.id, mid: track.mid }];
		});
		return { ...response, subscriptions };
	}

	public async renegotiate(user: MiUser, input: { roomId: string; connectionId: string; generation: number; sessionDescription: CloudflareRealtimeSessionDescription }): Promise<CloudflareRealtimeTracksResponse> {
		const participant = await this.authorizeParticipant(user, input.roomId);
		const connection = await this.liveConnectionService.assertCurrent(participant.id, input.connectionId, input.generation);
		if (connection.sessionId == null) throw new CallsMediaAccessError();
		await this.quotaService.touch(connection.applicationId, participant.id);
		return this.provider.renegotiate(connection.sessionId, input.sessionDescription);
	}

	public async closePublication(user: MiUser, input: { roomId: string; connectionId: string; generation: number; publicationId: string }): Promise<CloudflareRealtimeTracksResponse> {
		const participant = await this.authorizeParticipant(user, input.roomId);
		await this.liveConnectionService.assertCurrent(participant.id, input.connectionId, input.generation);
		const binding = await this.bindingService.getPublication(input.publicationId);
		if (binding.roomId !== input.roomId || binding.participantId !== participant.id || binding.generation !== input.generation) throw new CallsMediaAccessError();
		const response = await this.provider.closeTracks(binding.providerSessionId, [{ mid: binding.providerMid ?? undefined }], true);
		await this.bindingService.removePublication(binding.id);
		await this.quotaService.releaseTrack(binding.applicationId, binding.providerTrackName);
		if (binding.ready) {
			const room = await this.roomService.getRoom(input.roomId);
			await this.eventService.publish(input.roomId, room.revision, 'track', { participantId: participant.id, publicationId: binding.id, available: false, mediaKind: binding.mediaKind, mediaSource: binding.mediaSource ?? 'microphone' });
		}
		this.telemetry.lifecycle({ action: 'track-closed', roomId: input.roomId, participantId: participant.id, generation: input.generation, applicationId: binding.applicationId });
		return response;
	}

	public async reconcile(user: MiUser, roomId: string): Promise<{ roomRevision: number; publications: Array<{ id: string; participantId: string; mediaKind: 'audio' | 'video'; mediaSource: 'microphone' | 'camera' | 'screen'; screenPublicationId?: string }> }> {
		// Reserved participants still need publications to finish their media connection.
		const snapshot = await this.roomService.snapshot(user, roomId, true);
		const ownParticipantId = snapshot.participants.find(p => p.userId === user.id)?.id;
		const activeSpeakers = new Set(snapshot.participants.filter(p => p.role !== 'listener').map(p => p.id));
		const publications = (await this.bindingService.listRoomPublications(roomId))
			.filter(binding => activeSpeakers.has(binding.participantId) && (binding.ready || binding.participantId === ownParticipantId));
		return { roomRevision: snapshot.room.revision, publications: publications.map(binding => ({ id: binding.id, participantId: binding.participantId, mediaKind: binding.mediaKind, mediaSource: binding.mediaSource ?? 'microphone', ...(binding.screenPublicationId == null ? {} : { screenPublicationId: binding.screenPublicationId }) })) };
	}

	public async heartbeat(user: MiUser, roomId: string, connectionId: string, generation: number): Promise<void> {
		const participant = await this.authorizeParticipant(user, roomId);
		let connection: CallsLiveConnection;
		try {
			// Heartbeat uses an atomic Redis CAS so concurrent heartbeats in large rooms never contend on the room lock.
			connection = await this.liveConnectionService.heartbeat(participant.id, connectionId, generation);
		} catch (error) {
			if (!(error instanceof StaleCallsConnectionError)) throw error;
			// Serialize stale-generation recovery with createSession so a concurrent reconnect's TURN credentials are never revoked.
			await this.liveConnectionService.withRoomLock(roomId, async () => {
				const room = await this.roomService.getRoom(roomId);
				const current = await this.liveConnectionService.get(participant.id);
				if (current != null) {
					if (current.connectionId !== connectionId) await this.eventService.publish(roomId, room.revision, 'revoked', { participantId: participant.id, reason: 'replaced', connectionId, generation });
				} else {
					await this.revocationService.revokeLostGeneration(participant, generation, room.revision, connectionId);
				}
			});
			throw error;
		}
		if (participant.role === 'host') await this.liveConnectionService.touchHost(roomId);
		await this.bindingService.heartbeat(roomId, participant.id, generation);
		const publications = await this.bindingService.listGenerationPublications(participant.id, generation);
		await this.quotaService.touch(connection.applicationId, participant.id, publications.map(binding => binding.providerTrackName));
	}

	public async authorizeParticipant(user: MiUser, roomId: string): Promise<MiCallsParticipant> {
		const room = await this.roomService.getRoom(roomId);
		try {
			await this.roomService.assertCanAccess(user, room);
			await this.roomService.assertCanJoin(user);
		} catch (error) {
			if (error instanceof CallsFeatureDisabledError || (error instanceof CallsRoomError && error.code === 'access-denied')) {
				await this.roomService.leave(user, roomId, undefined, { force: true }).catch(leaveError => {
					if (!(leaveError instanceof CallsRoomError && leaveError.code === 'participant-not-found')) throw leaveError;
				});
			}
			throw error;
		}
		if (room.state !== 'open') throw new CallsRoomError('invalid-state');
		const participant = await this.participantsRepository.findOneBy({ roomId, userId: user.id, state: 'active' });
		if (participant == null) throw new CallsRoomError('participant-not-found');
		return participant;
	}

	private async assertPublishAuthorized(user: MiUser, roomId: string, connectionId: string, generation: number, mediaSource: 'microphone' | 'camera' | 'screen'): Promise<{ participant: MiCallsParticipant; connection: CallsLiveConnection }> {
		const participant = await this.authorizeParticipant(user, roomId);
		if (participant.role === 'listener') throw new CallsMediaAccessError();
		await this.roomService.assertCanPublish(user, mediaSource);
		const connection = await this.liveConnectionService.assertCurrent(participant.id, connectionId, generation);
		return { participant, connection };
	}

	private async cleanUp(scope: { operation: string; roomId: string; participantId: string; generation: number }, cleanup: () => Promise<unknown>): Promise<void> {
		try {
			await cleanup();
		} catch (error) {
			this.telemetry.cleanupFailure({ ...scope, error: error instanceof Error ? error.message : String(error) });
		}
	}
}
