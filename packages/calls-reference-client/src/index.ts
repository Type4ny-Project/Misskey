/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Stream, api, calls } from 'misskey-js';
import type { Channels, IChannelConnection } from 'misskey-js';

export class CallsReferenceClient {
	private api: api.APIClient;
	private stream: Stream;
	private channel: IChannelConnection<Channels['callsRoom']> | null = null;
	private peer: RTCPeerConnection | null = null;
	private localTrack: MediaStreamTrack | null = null;
	private participantId: string | null = null;
	private connectionId = crypto.randomUUID();
	private generation = 0;
	private mediaCredential = '';
	private credentialExpiresAt = 0;
	private subscriptions = new Set<string>();
	private tracker = new calls.CallsEventSequenceTracker();
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

	constructor(origin: string, credential: string) {
		this.api = new api.APIClient({ origin, credential });
		this.stream = new Stream(origin, { token: credential });
	}

	public async checkCompatibility() {
		const capabilities = await this.api.request('calls/capabilities', {});
		return calls.negotiateCallsCompatibility(capabilities, { requiredExtensions: ['websocket-room-events'] });
	}

	public async join(roomId: string, publishMicrophone = false): Promise<void> {
		const compatibility = await this.checkCompatibility();
		if (!compatibility.compatible) throw new Error(compatibility.reason);
		await this.api.request('calls/rooms/join', { roomId });
		const channel = this.stream.useChannel('callsRoom', { roomId });
		this.channel = channel;
		for (const event of ['lifecycle', 'participant', 'role', 'speakerRequest', 'mute', 'speaking', 'track'] as const) {
			channel.on(event, payload => {
				const sequence = this.tracker.accept(payload.sequence, payload.roomRevision);
				if (sequence === 'duplicate') return;
				if (sequence === 'gap') void this.reconcileAuthoritativeState(roomId);
				if (event === 'track') void this.reconcile(roomId);
			});
		}
		channel.on('revoked', payload => {
			const sequence = this.tracker.accept(payload.sequence, payload.roomRevision);
			if (sequence === 'duplicate') return;
			if (sequence === 'gap') void this.reconcileAuthoritativeState(roomId);
			if (payload.participantId == null || payload.participantId === this.participantId) {
				this.closeMedia(payload.reason !== 'stale-generation');
				if (payload.reason === 'stale-generation') void this.createMediaSession(roomId);
			}
		});

		if (publishMicrophone) {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			this.localTrack = stream.getAudioTracks()[0] ?? null;
		}
		await this.createMediaSession(roomId);
	}

	// The browser integration calls this after transport connection and successful audio playback.
	public confirmReady(): void {
		if (this.peer == null || this.generation === 0) return;
		this.channel?.send('ready', { connectionId: this.connectionId, generation: this.generation });
	}

	private async createMediaSession(roomId: string): Promise<void> {
		this.peer?.close();
		this.subscriptions.clear();
		const turn = await this.api.request('calls/media/turn-credentials', { roomId }).catch(() => null);
		const peer = new RTCPeerConnection({ iceServers: turn?.iceServers ?? [], bundlePolicy: 'max-bundle' });
		this.peer = peer;
		const session = await this.api.request('calls/media/session/create', { roomId, connectionId: this.connectionId, operationId: crypto.randomUUID() });
		this.participantId = session.participantId;
		this.generation = session.generation;
		this.mediaCredential = session.mediaCredential;
		this.credentialExpiresAt = Date.parse(session.credentialExpiresAt);
		if (this.heartbeatTimer != null) clearInterval(this.heartbeatTimer);
		this.heartbeatTimer = setInterval(() => this.channel?.send('heartbeat', { connectionId: this.connectionId, generation: this.generation }), 30_000);
		if (this.localTrack != null) {
			const transceiver = peer.addTransceiver(this.localTrack, { direction: 'sendonly' });
			const capabilities = (typeof RTCRtpSender !== 'undefined' ? RTCRtpSender.getCapabilities?.('audio') : undefined)
				?? (typeof RTCRtpReceiver !== 'undefined' ? RTCRtpReceiver.getCapabilities?.('audio') : undefined);
			if (capabilities != null && typeof transceiver.setCodecPreferences === 'function') transceiver.setCodecPreferences(calls.preferCallsOpus(capabilities.codecs));
			const offer = await peer.createOffer();
			await peer.setLocalDescription(offer);
			await this.waitForIceGathering(peer);
			await this.ensureCredential(roomId);
			if (this.peer !== peer) return;
			const published = await this.api.request('calls/media/tracks/publish', {
				...this.mediaParams(roomId), mid: transceiver.mid ?? '0',
				sessionDescription: { type: 'offer', sdp: peer.localDescription?.sdp ?? offer.sdp ?? '' },
			});
			if (this.peer !== peer) return;
			await this.applyNegotiation(roomId, published.negotiation);
			await this.waitForOutboundRtp(peer, transceiver);
			if (this.peer !== peer) return;
			await this.ensureCredential(roomId);
			if (this.peer !== peer) return;
			await this.api.request('calls/media/tracks/activate', { ...this.mediaParams(roomId), publicationId: published.publicationId });
		}
		if (this.peer !== peer) return;
		await this.reconcile(roomId);
	}

	private mediaParams(roomId: string) {
		return {
			roomId, participantId: this.participantId!, connectionId: this.connectionId, generation: this.generation,
			operationId: crypto.randomUUID(), mediaCredential: this.mediaCredential,
		};
	}

	private async reconcile(roomId: string): Promise<void> {
		if (this.peer == null || this.participantId == null) return;
		const state = await this.api.request('calls/media/reconcile', { roomId });
		const remotePublications = state.publications.filter(publication => publication.participantId !== this.participantId && publication.mediaKind === 'audio');
		const availableIds = new Set(remotePublications.map(publication => publication.id));
		for (const id of this.subscriptions) if (!availableIds.has(id)) this.subscriptions.delete(id);
		const publicationIds = remotePublications.filter(publication => !this.subscriptions.has(publication.id)).map(publication => publication.id);
		if (publicationIds.length === 0) return;
		await this.ensureCredential(roomId);
		const negotiation = await this.api.request('calls/media/tracks/subscribe', { ...this.mediaParams(roomId), publicationIds });
		await this.applyNegotiation(roomId, negotiation);
		for (const subscription of negotiation.subscriptions) this.subscriptions.add(subscription.publicationId);
	}

	private async ensureCredential(roomId: string): Promise<void> {
		if (Date.now() < this.credentialExpiresAt - 10_000 || this.participantId == null) return;
		const refreshed = await this.api.request('calls/media/credential/refresh', this.mediaParams(roomId));
		this.mediaCredential = refreshed.mediaCredential;
		this.credentialExpiresAt = Date.parse(refreshed.credentialExpiresAt);
	}

	private async reconcileAuthoritativeState(roomId: string): Promise<void> {
		await this.api.request('calls/rooms/show', { roomId });
		await this.reconcile(roomId);
	}

	private async applyNegotiation(roomId: string, negotiation: { sessionDescription: { type: 'offer' | 'answer'; sdp: string } | null; requiresImmediateRenegotiation: boolean }, depth = 0): Promise<void> {
		const peer = this.peer;
		if (peer == null || this.participantId == null || negotiation.sessionDescription == null) return;
		if (depth > 5) throw new Error('Too many consecutive renegotiations');
		await peer.setRemoteDescription(negotiation.sessionDescription);
		if (negotiation.sessionDescription.type !== 'offer') return;
		try {
			const answer = await peer.createAnswer();
			await peer.setLocalDescription(answer);
			await this.waitForIceGathering(peer);
			await this.ensureCredential(roomId);
			if (this.peer !== peer) return;
			const result = await this.api.request('calls/media/renegotiate', {
				...this.mediaParams(roomId),
				sessionDescription: { type: 'answer', sdp: peer.localDescription?.sdp ?? answer.sdp ?? '' },
			});
			if (this.peer !== peer) return;
			if (result.sessionDescription != null) await this.applyNegotiation(roomId, result, depth + 1);
		} catch (error) {
			if (this.peer === peer && peer.signalingState === 'have-remote-offer') {
				await peer.setRemoteDescription({ type: 'rollback' }).catch(() => undefined);
			}
			throw error;
		}
	}

	private async waitForOutboundRtp(peer: RTCPeerConnection, transceiver: RTCRtpTransceiver): Promise<void> {
		if (typeof transceiver.sender?.getStats !== 'function') return;
		const deadline = Date.now() + 1_500;
		while (Date.now() < deadline) {
			if (this.peer !== peer) return;
			const report = await transceiver.sender.getStats().catch(() => null);
			let sent = false;
			report?.forEach(stat => {
				if (stat.type === 'outbound-rtp' && typeof stat.packetsSent === 'number' && stat.packetsSent > 0) sent = true;
			});
			if (sent) return;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
	}

	private async waitForIceGathering(peer: RTCPeerConnection): Promise<void> {
		if (peer.iceGatheringState == null || peer.iceGatheringState === 'complete') return;
		if (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed') return;
		const iceServers = peer.getConfiguration?.().iceServers ?? [];
		const hasTurn = iceServers.some(server => (Array.isArray(server.urls) ? server.urls : [server.urls]).some(url => /^turns?:/i.test(url)));
		await new Promise<void>(resolve => {
			let settled = false;
			let graceTimer: ReturnType<typeof setTimeout> | null = null;
			let maxTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (maxTimer != null) clearTimeout(maxTimer);
				if (graceTimer != null) clearTimeout(graceTimer);
				peer.removeEventListener?.('icegatheringstatechange', onState);
				peer.removeEventListener?.('icecandidate', onCandidate);
				resolve();
			};
			const onState = () => { if (peer.iceGatheringState === 'complete') finish(); };
			const onCandidate = (event: RTCPeerConnectionIceEvent) => {
				if (event.candidate == null) {
					finish();
					return;
				}
				const isRelay = event.candidate.type === 'relay' || /\btyp relay\b/.test(event.candidate.candidate);
				if ((!hasTurn || isRelay) && graceTimer == null) graceTimer = setTimeout(finish, 500);
			};
			maxTimer = setTimeout(finish, hasTurn ? 4_000 : 2_500);
			peer.addEventListener?.('icegatheringstatechange', onState);
			peer.addEventListener?.('icecandidate', onCandidate);
		});
	}

	public async close(roomId: string): Promise<void> {
		this.channel?.dispose();
		if (this.heartbeatTimer != null) clearInterval(this.heartbeatTimer);
		this.heartbeatTimer = null;
		this.closeMedia();
		await this.api.request('calls/rooms/leave', {
			roomId,
			...(this.generation > 0 ? { connectionId: this.connectionId, generation: this.generation } : {}),
		});
	}

	private closeMedia(stopMicrophone = true): void {
		this.peer?.close();
		this.peer = null;
		this.subscriptions.clear();
		if (stopMicrophone) {
			this.localTrack?.stop();
			this.localTrack = null;
		}
	}
}
