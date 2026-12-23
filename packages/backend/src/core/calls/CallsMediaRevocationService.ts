/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { CallsParticipantsRepository, CallsRoomsRepository, MiCallsParticipant } from '@/models/_.js';
import { CallsEventService } from './CallsEventService.js';
import { CallsLiveConnectionService, type CallsLiveConnection } from './CallsLiveConnectionService.js';
import { CallsMediaBindingService, type CallsPublicationBinding, type CallsSubscriptionBinding } from './CallsMediaBindingService.js';
import { CloudflareRealtimeClient } from './CloudflareRealtimeClient.js';
import { CallsTurnCredentialStoreService } from './CallsTurnCredentialStoreService.js';
import { CallsApplicationQuotaService } from './CallsApplicationQuotaService.js';

export type CallsRevocationReason = 'access' | 'moderation' | 'room-ended' | 'logout' | 'stale-generation';

@Injectable()
export class CallsMediaRevocationService {
	constructor(
		@Inject(DI.callsRoomsRepository)
		private roomsRepository: CallsRoomsRepository,
		@Inject(DI.callsParticipantsRepository)
		private participantsRepository: CallsParticipantsRepository,
		private liveConnections: CallsLiveConnectionService,
		private bindings: CallsMediaBindingService,
		private provider: CloudflareRealtimeClient,
		private events: CallsEventService,
		private turnCredentials: CallsTurnCredentialStoreService,
		private quota: CallsApplicationQuotaService,
	) {}

	public async revokeParticipant(participant: MiCallsParticipant, roomRevision: number, reason: CallsRevocationReason, options?: { skipIfLive?: boolean }): Promise<void> {
		const connection = await this.liveConnections.get(participant.id);
		if (connection != null) {
			if (options?.skipIfLive) {
				// Participant rejoined with a new live connection before sweeper cleanup ran; close only older generations.
				const stalePublications = (await this.bindings.listRoomPublications(participant.roomId))
					.filter(binding => binding.participantId === participant.id && binding.generation < connection.generation);
				for (const generation of new Set(stalePublications.map(binding => binding.generation))) {
					await this.bestEffort('Provider track close failed during stale participant cleanup', () => this.closeGeneration(participant.id, generation));
				}
				return;
			}
			// Invalidate first so an in-flight media operation cannot retain new tracks.
			await this.liveConnections.clear(participant.id, connection.connectionId, connection.generation);
			await this.bestEffort('Provider track close failed during participant revocation', () => this.closeGeneration(participant.id, connection.generation));
			await this.quota.release(connection.applicationId, participant.id);
		} else {
			// The live connection expires before its media bindings, so an absent host may still be publishing.
			const publications = (await this.bindings.listRoomPublications(participant.roomId)).filter(binding => binding.participantId === participant.id);
			for (const generation of new Set(publications.map(binding => binding.generation))) {
				await this.bestEffort('Provider track close failed during participant revocation', () => this.closeGeneration(participant.id, generation));
			}
			for (const applicationId of new Set(publications.map(binding => binding.applicationId))) await this.quota.release(applicationId, participant.id);
		}
		await this.bestEffort('TURN revocation failed during participant revocation', () => this.turnCredentials.revokeParticipant(participant.id));
		await this.events.publish(participant.roomId, roomRevision, 'revoked', { participantId: participant.id, reason });
	}

	public async stopParticipantMicrophone(participant: MiCallsParticipant, roomRevision: number): Promise<void> {
		const publications = (await this.bindings.listRoomPublications(participant.roomId))
			.filter(binding => binding.participantId === participant.id && (binding.mediaSource ?? 'microphone') === 'microphone');
		if (publications.length === 0) return;
		try {
			await this.closeProviderPublications(publications);
		} catch (error) {
			// Retain bindings when provider track close fails so subsequent retries/revocations do not leave ghost tracks.
			console.error('[Calls] Provider microphone close failed during moderation mute', error);
			return;
		}
		for (const publication of publications) {
			await this.events.publish(participant.roomId, roomRevision, 'track', {
				participantId: participant.id,
				publicationId: publication.id,
				available: false,
				mediaKind: 'audio',
				mediaSource: 'microphone',
			});
			await this.bindings.removePublication(publication.id);
		}
	}

	public async stopParticipantVideo(participant: MiCallsParticipant, mediaSource: 'camera' | 'screen', roomRevision: number): Promise<void> {
		const publications = (await this.bindings.listRoomPublications(participant.roomId)).filter(binding => binding.participantId === participant.id && binding.mediaSource === mediaSource);
		await this.closeProviderPublications(publications);
		for (const publication of publications) {
			await this.bindings.removePublication(publication.id);
		}
		// The source remains known on retry even after its publication bindings are removed.
		await this.events.publish(participant.roomId, roomRevision, 'videoStopped', { participantId: participant.id, mediaSource });
	}

	public async closeGeneration(participantId: string, generation: number): Promise<void> {
		const publications = await this.bindings.listGenerationPublications(participantId, generation);
		const subscriptions = await this.bindings.listSubscriptions(participantId, generation);
		try {
			await this.closeProviderPublications(publications, subscriptions);
		} finally {
			// Always clear local bindings so permanent provider errors cannot leave ghost tracks behind.
			await this.bindings.clearGeneration(participantId, generation);
			await this.bindings.clearSubscriptions(participantId, generation);
		}
	}

	public async revokeLostGeneration(participant: MiCallsParticipant, generation: number, roomRevision: number, connectionId: string): Promise<void> {
		const publications = await this.bindings.listGenerationPublications(participant.id, generation);
		await this.closeGeneration(participant.id, generation);
		for (const applicationId of new Set(publications.map(publication => publication.applicationId))) {
			await this.quota.release(applicationId, participant.id);
		}
		await this.turnCredentials.revokeParticipant(participant.id);
		await this.events.publish(participant.roomId, roomRevision, 'revoked', { participantId: participant.id, reason: 'stale-generation', connectionId, generation });
	}

	public async revokeDisconnectedGeneration(participant: MiCallsParticipant, connection: CallsLiveConnection, roomRevision: number): Promise<{ participantId: string; generation: number }> {
		await this.quota.release(connection.applicationId, participant.id);
		await this.turnCredentials.revokeParticipant(participant.id);
		await this.events.publish(participant.roomId, roomRevision, 'revoked', { participantId: participant.id, reason: 'access', connectionId: connection.connectionId, generation: connection.generation });
		return { participantId: participant.id, generation: connection.generation };
	}

	public async revokeRoom(roomId: string, roomRevision: number, reason: CallsRevocationReason): Promise<void> {
		const participants = await this.participantsRepository.findBy({ roomId, state: 'active' });
		await Promise.all(participants.map(participant => this.revokeParticipant(participant, roomRevision, reason)));
	}

	public async revokeChatRoomUser(chatRoomId: string, userId: string): Promise<void> {
		const rooms = await this.roomsRepository.findBy({ chatRoomId, attachmentType: 'chatRoom', state: 'open' });
		for (const room of rooms) {
			const participant = await this.participantsRepository.findOneBy({ roomId: room.id, userId, state: 'active' });
			if (participant != null) await this.revokeParticipant(participant, room.revision, 'access');
		}
	}

	public async revokeChatRoom(chatRoomId: string): Promise<void> {
		const rooms = await this.roomsRepository.findBy({ chatRoomId, attachmentType: 'chatRoom', state: 'open' });
		for (const room of rooms) {
			await this.revokeRoom(room.id, room.revision, 'room-ended');
			this.events.publishRoomsList('updated', { roomId: room.id, action: 'ended' });
		}
	}

	public async revokeUser(userId: string, reason: CallsRevocationReason): Promise<void> {
		const participants = await this.participantsRepository.findBy({ userId, state: 'active' });
		for (const participant of participants) {
			const room = await this.roomsRepository.findOneBy({ id: participant.roomId });
			if (room != null) await this.revokeParticipant(participant, room.revision, reason);
		}
	}

	public async closeProviderPublications(publications: CallsPublicationBinding[], subscriptions: CallsSubscriptionBinding[] = []): Promise<void> {
		const bySession = Map.groupBy([...publications, ...subscriptions], publication => publication.providerSessionId);
		const results = await Promise.allSettled([...bySession].map(async ([sessionId, sessionPublications]) => {
			await this.provider.closeTracks(
				sessionId,
				sessionPublications.map(publication => ({ mid: publication.providerMid ?? undefined })),
				true,
			);
			return sessionId;
		}));
		const succeededSessions = new Set(results
			.filter((result): result is PromiseFulfilledResult<string> => result.status === 'fulfilled')
			.map(result => result.value));
		await Promise.all(publications
			.filter(publication => succeededSessions.has(publication.providerSessionId))
			.map(publication => this.bestEffort('Quota release failed after provider track close', () => this.quota.releaseTrack(publication.applicationId, publication.providerTrackName))));
		const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
		if (failed != null) throw failed.reason;
	}

	private async bestEffort(label: string, action: () => Promise<unknown>): Promise<void> {
		try {
			await action();
		} catch (error) {
			console.error(`[Calls] ${label}`, error);
		}
	}
}
