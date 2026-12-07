/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, Scope } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { bindThis } from '@/decorators.js';
import type { GlobalEvents } from '@/core/GlobalEventService.js';
import { CallsFeatureDisabledError, CallsRoomError, CallsRoomService } from '@/core/calls/CallsRoomService.js';
import { CallsMediaService } from '@/core/calls/CallsMediaService.js';
import { CallsLiveConnectionService } from '@/core/calls/CallsLiveConnectionService.js';
import { CallsEntityService } from '@/core/entities/CallsEntityService.js';
import { DI } from '@/di-symbols.js';
import type { CallsParticipantsRepository } from '@/models/_.js';
import type { JsonObject, JsonValue } from '@/misc/json-value.js';
import Channel, { type ChannelRequest } from '../channel.js';

@Injectable({ scope: Scope.TRANSIENT })
export class CallsRoomChannel extends Channel {
	private static readonly accessCacheTtlMs = 10_000;
	public readonly chName = 'callsRoom';
	public static shouldShare = false;
	public static requireCredential = true as const;
	public static kind = 'read:calls';
	private roomId: string;
	private verifiedRoomRevision = -1;
	private accessVerifiedUntil = 0;

	constructor(
		@Inject(REQUEST) request: ChannelRequest,
		private callsRoomService: CallsRoomService,
		private callsMediaService: CallsMediaService,
		@Inject(DI.callsParticipantsRepository)
		private callsParticipantsRepository: CallsParticipantsRepository,
		private callsEntityService: CallsEntityService,
		private callsLiveConnectionService: CallsLiveConnectionService,
	) { super(request); }

	@bindThis
	public async init(params: JsonObject): Promise<boolean> {
		if (typeof params.roomId !== 'string' || this.user == null) return false;
		this.roomId = params.roomId;
		try {
			const room = await this.callsRoomService.getRoom(this.roomId);
			await this.callsRoomService.assertCanAccess(this.user, room);
			this.verifiedRoomRevision = room.revision;
			this.accessVerifiedUntil = Date.now() + CallsRoomChannel.accessCacheTtlMs;
		} catch { return false; }
		this.subscriber.on(`callsRoomStream:${this.roomId}`, this.onEvent);
		return true;
	}

	private canSkipAccessCheck(data: GlobalEvents['callsRoom']['payload']): boolean {
		if (Date.now() >= this.accessVerifiedUntil) return false;
		if (data.type === 'speaking') return true;
		return (data.type === 'mute' || data.type === 'track' || data.type === 'videoStopped' || data.type === 'speakerRequest')
			&& data.body.roomRevision === this.verifiedRoomRevision;
	}

	@bindThis
	private async onEvent(data: GlobalEvents['callsRoom']['payload']) {
		if (this.user == null) return;
		if (this.canSkipAccessCheck(data)) {
			this.send(data.type, data.body);
			return;
		}
		let room: Awaited<ReturnType<CallsRoomService['getRoom']>>;
		try {
			room = await this.callsRoomService.getRoom(this.roomId);
			await this.callsRoomService.assertCanAccess(this.user, room);
			this.verifiedRoomRevision = room.revision;
			this.accessVerifiedUntil = Date.now() + CallsRoomChannel.accessCacheTtlMs;
		} catch (error) {
			this.dispose();
			if (error instanceof CallsFeatureDisabledError || (error instanceof CallsRoomError && error.code === 'access-denied')) {
				await this.callsRoomService.leave(this.user, this.roomId, undefined, { force: true }).catch(leaveError => {
					if (!(leaveError instanceof CallsRoomError && leaveError.code === 'participant-not-found')) console.error('[Calls] Access revocation failed', leaveError);
				});
			}
			this.send('revoked', {
				sequence: data.body.sequence,
				roomRevision: data.body.roomRevision,
				occurredAt: new Date().toISOString(),
				reason: 'access',
			});
			return;
		}
		if (data.type === 'participant' && (data.body.action === 'joined' || data.body.action === 'updated')) {
			const participant = await this.callsParticipantsRepository.findOneBy({ id: data.body.participantId, roomId: this.roomId });
			if (participant != null && await this.callsLiveConnectionService.isReady(participant.id)) {
				const [packedParticipant] = await this.callsEntityService.packParticipants([participant], this.user);
				this.send(data.type, data.body.action === 'updated'
					? { ...data.body, participant: packedParticipant, moderatorUserIds: room.moderatorUserIds }
					: { ...data.body, participant: packedParticipant });
				return;
			}
		}
		this.send(data.type, data.body);
	}

	@bindThis
	public onMessage(type: string, body: JsonValue) {
		if (this.user == null || (this.connection.token != null && !this.connection.token.permission.includes('write:calls'))) return;
		if (type === 'mute' && typeof body === 'boolean') void this.callsRoomService.setMuted(this.user, this.roomId, body).catch(() => undefined);
		if (type === 'speaking' && typeof body === 'boolean') void this.callsRoomService.reportSpeaking(this.user, this.roomId, body).catch(() => undefined);
		if (type === 'heartbeat' && typeof body === 'object' && body != null && !Array.isArray(body) && typeof body.connectionId === 'string' && typeof body.generation === 'number') {
			void this.callsMediaService.heartbeat(this.user, this.roomId, body.connectionId, body.generation).catch(() => undefined);
		}
		if (type === 'ready' && typeof body === 'object' && body != null && !Array.isArray(body) && typeof body.connectionId === 'string' && typeof body.generation === 'number') {
			void this.callsRoomService.confirmReady(this.user, this.roomId, { connectionId: body.connectionId, generation: body.generation }).catch(() => undefined);
		}
	}

	@bindThis
	public dispose() { this.subscriber.off(`callsRoomStream:${this.roomId}`, this.onEvent); }
}
