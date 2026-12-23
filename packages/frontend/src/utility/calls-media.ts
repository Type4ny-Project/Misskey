/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { getCallsConnectionInfo } from './calls-connection-info.js';
import {
	applyCallsCodecPreferences,
	callsVideoConstraints,
	detectCallsMediaCapabilities,
	normalizeCallsMediaError,
	normalizeCallsStats,
	sanitizeCallsRemoteSdp,
	sumCallsStatsBytes,
	waitForCallsIceGathering,
} from './calls-media-core.js';
import { CallsMicrophoneManager } from './calls-microphone.js';
import type { CallsConnectionInfo } from './calls-connection-info.js';
import type { CallsNormalizedStats } from './calls-media-core.js';
import type { CallsNoiseSuppressionMode } from './calls-noise-suppression.js';
import { misskeyApi } from '@/utility/misskey-api.js';

export type CallsVideoSource = 'camera' | 'screen';
export type CallsMediaSource = 'microphone' | CallsVideoSource;
export type CallsVideoQuality = { height: 480 | 720 | 1080 | 1440 | 2160 | 'source'; frameRate: 15 | 30 | 60 | 90 | 120 | 144 };
export type CallsRemotePublication = { id: string; participantId: string; mediaKind: 'audio' | 'video'; mediaSource: CallsMediaSource; screenPublicationId?: string };
export type CallsMediaState = 'idle' | 'acquiring-media' | 'creating-session' | 'negotiating' | 'connected' | 'reconnecting' | 'leaving' | 'closed' | 'failed';
export type CallsMediaFailure = 'unsupported' | 'permission-denied' | 'device-not-found' | 'hardware-failure' | 'constraint-mismatch' | 'permission-pending' | 'negotiation-failed';
export type CallsMediaControllerOptions = {
	roomId: string;
	role: 'host' | 'speaker' | 'listener';
	canUseMicrophone?: boolean;
	previousConnection?: { connectionId: string; generation: number };
	replaceExisting?: boolean;
	onState?: (state: CallsMediaState, failure: CallsMediaFailure | null) => void;
	onRemoteTrack?: (track: MediaStreamTrack, publication: CallsRemotePublication) => void;
	onStats?: (stats: CallsNormalizedStats, speaking: boolean) => void;
	onReady?: () => void;
	onLocalTrack?: (source: CallsVideoSource, track: MediaStreamTrack | null, id: string) => void;
	onMicrophoneTrack?: (track: MediaStreamTrack | null) => void;
	onMicrophoneClosed?: () => void;
	onNoiseSuppressionChanged?: (mode: CallsNoiseSuppressionMode) => void;
	onInputLevel?: (level: number, transmitting: boolean) => void;
	onRemoteRemoved?: (publicationId: string) => void;
	onError?: (error: unknown) => void;
};

type CallsLocalTrack = { track: MediaStreamTrack; publicationId?: string; transceiver?: RTCRtpTransceiver };
type CallsLocalVideo = CallsLocalTrack & { source: CallsVideoSource; audio?: CallsLocalTrack };
type CallsNegotiation = { sessionDescription: { type: 'offer' | 'answer'; sdp: string } | null; requiresImmediateRenegotiation: boolean };

export async function captureCallsCamera(deviceId: string | undefined, quality: CallsVideoQuality): Promise<MediaStream> {
	return navigator.mediaDevices.getUserMedia({ video: { ...callsVideoConstraints(quality), deviceId: deviceId == null ? undefined : { exact: deviceId } }, audio: false });
}

export class CallsMediaController {
	public state: CallsMediaState = 'idle';
	public failure: CallsMediaFailure | null = null;
	public generation = 0;
	public participantId: string | null = null;

	private mic: CallsMicrophoneManager;
	private microphoneTrack: CallsLocalTrack | null = null;
	private peer: RTCPeerConnection | null = null;
	private peerAbort: AbortController | null = null;
	private localVideos = new Map<string, CallsLocalVideo>();
	private remotePublications = new Map<string, CallsRemotePublication>();
	private receivedRemoteTracks = new Map<string, MediaStreamTrack>();
	private publications = new Set<string>();
	private closedPublicationIds = new Set<string>();
	private subscribedPublications = new Set<string>();
	private connectionId: string = crypto.randomUUID();
	private queue = Promise.resolve();
	private reconnectTimer: number | null = null;
	private reconnectPromise: Promise<void> | null = null;
	private subscribeRetryTimer: number | null = null;
	private subscribeRetryAttempt = 0;
	private turnRefreshTimer: number | null = null;
	private mediaCredential: string | null = null;
	private credentialExpiresAt = 0;
	private statsTimer: number | null = null;
	private lastStatsBytes = 0;
	private lastStatsAt = 0;
	private speaking = false;
	private reconnectReason: CallsNormalizedStats['reconnectReason'] = null;
	private reconnectStartedAt = 0;
	private recoveryTimeMs: number | null = null;

	private role: 'host' | 'speaker' | 'listener';
	private options: CallsMediaControllerOptions;

	public get localTrack(): MediaStreamTrack | null { return this.mic.outputTrack; }

	public get connectionIdentity(): { connectionId: string; generation: number } | null {
		return this.generation === 0 ? null : { connectionId: this.connectionId, generation: this.generation };
	}

	constructor(options: CallsMediaControllerOptions) {
		this.options = options;
		this.role = options.role;
		if (options.previousConnection != null) {
			this.connectionId = options.previousConnection.connectionId;
			this.generation = options.previousConnection.generation;
		}
		this.mic = new CallsMicrophoneManager({
			onTrackChanged: track => this.options.onMicrophoneTrack?.(track),
			onNoiseSuppressionChanged: mode => this.options.onNoiseSuppressionChanged?.(mode),
			onInputLevel: (level, transmitting) => this.options.onInputLevel?.(level, transmitting),
			onDeviceLost: () => void this.recoverFromDeviceLoss(),
		});
	}

	public async getConnectionInfo(): Promise<CallsConnectionInfo | null> {
		const peer = this.peer;
		if (peer == null) return null;
		const report = await peer.getStats();
		return peer === this.peer ? getCallsConnectionInfo(report, peer.connectionState, peer.getConfiguration().iceServers ?? []) : null;
	}

	public async connect(deviceId?: string): Promise<void> {
		this.mic.deviceId = deviceId;
		const capabilities = detectCallsMediaCapabilities();
		if (!capabilities.secureContext || !capabilities.peerConnection || !capabilities.transceiver) {
			this.fail('unsupported');
			return;
		}
		try {
			if (this.canAcquireMicrophone() && capabilities.getUserMedia) {
				this.setState('acquiring-media');
				try {
					this.mic.activate(await this.mic.acquire(deviceId, () => this.isClosed()));
				} catch (error) {
					if (!(error instanceof DOMException) || !['NotFoundError', 'NotReadableError', 'NotAllowedError', 'SecurityError'].includes(error.name)) throw error;
					console.warn('[Calls] Joining without microphone:', error.name);
				}
			}
			await this.enqueue(() => this.createConnection());
		} catch (error) {
			if (this.isClosed()) return;
			if (error instanceof DOMException && error.name === 'AbortError') {
				this.setState('idle');
				return;
			}
			this.cleanupPeer(true);
			this.fail(error instanceof DOMException ? normalizeCallsMediaError(error) : 'negotiation-failed');
			throw error;
		}
	}

	public cancelMicrophoneRequest(): void {
		this.mic.cancelAcquisition();
	}

	public reconcile(): Promise<boolean> {
		if (this.reconnectPromise != null) return this.reconnectPromise.then(() => false);
		if (!this.isClosed() && this.generation !== 0 && (this.state === 'failed' || this.peer?.connectionState === 'failed' || this.peer?.connectionState === 'disconnected')) {
			return this.scheduleReconnect(this.peer?.connectionState === 'disconnected' ? 'disconnected' : 'failed').then(() => false);
		}
		return this.enqueue(() => this.reconcileNow());
	}

	public async startVideo(source: CallsVideoSource, deviceId?: string, quality: CallsVideoQuality = { height: 720, frameRate: 30 }, previewStream?: MediaStream): Promise<void> {
		if (this.role === 'listener' || this.isClosed() || this.peer == null || (source === 'camera' && this.localVideos.has('camera'))) {
			previewStream?.getTracks().forEach(track => track.stop());
			return;
		}
		// Call directly from the click handler so screen capture retains user activation.
		const stream = source === 'camera'
			? previewStream ?? await captureCallsCamera(deviceId, quality)
			: await navigator.mediaDevices.getDisplayMedia({ video: callsVideoConstraints(quality), audio: true });
		const track = stream.getVideoTracks()[0];
		const audio = source === 'screen' ? stream.getAudioTracks()[0] : undefined;
		for (const extra of stream.getTracks()) if (extra !== track && extra !== audio) extra.stop();
		if (this.isClosed() || this.peer == null) { track?.stop(); audio?.stop(); return; }
		if (track == null) { audio?.stop(); throw new DOMException('No video track', 'NotFoundError'); }
		track.contentHint = source === 'screen' ? 'detail' : 'motion';
		const id = source === 'camera' ? 'camera' : crypto.randomUUID();
		const video: CallsLocalVideo = { source, track, audio: audio == null ? undefined : { track: audio } };
		this.localVideos.set(id, video);
		audio?.addEventListener('ended', () => {
			if (this.localVideos.get(id) !== video || video.audio?.track !== audio) return;
			const media = video.audio;
			video.audio = undefined;
			media.track.stop();
			void this.enqueue(() => this.closePublishedTrack(media)).catch(error => this.options.onError?.(error));
		}, { once: true });
		this.options.onLocalTrack?.(source, track, id);
		this.watchVideoTrackEnd(id, source, track);
		try {
			await this.enqueue(async () => {
				await this.publishTrack(source, video);
				if (video.publicationId != null && video.audio != null && this.localVideos.get(id) === video) {
					await this.publishTrack('screen', video.audio, video.publicationId);
				}
			});
		} catch (error) {
			await this.stopVideo(source, id).catch(() => undefined);
			throw error;
		}
	}

	public async setVideoQuality(source: CallsVideoSource, quality: CallsVideoQuality): Promise<void> {
		if (this.isClosed()) return;
		await this.enqueue(async () => {
			if (this.isClosed()) return;
			for (const video of this.localVideos.values()) {
				if (video.source === source) await video.track.applyConstraints(callsVideoConstraints(quality));
			}
		});
	}

	public async switchCamera(deviceId: string | undefined, quality: CallsVideoQuality = { height: 720, frameRate: 30 }): Promise<void> {
		const video = this.localVideos.get('camera');
		if (video == null) return;
		const stream = await captureCallsCamera(deviceId, quality);
		const track = stream.getVideoTracks()[0];
		for (const extra of stream.getTracks()) if (extra !== track) extra.stop();
		if (track == null) throw new DOMException('No video track', 'NotFoundError');
		if (this.isClosed() || this.localVideos.get('camera') !== video) { track.stop(); return; }
		try {
			await this.enqueue(async () => {
				if (this.isClosed() || this.localVideos.get('camera') !== video) { track.stop(); return; }
				await video.transceiver?.sender.replaceTrack(track);
				if (this.isClosed() || this.localVideos.get('camera') !== video) { track.stop(); return; }
				video.track.stop();
				video.track = track;
				track.contentHint = 'motion';
				this.options.onLocalTrack?.('camera', track, 'camera');
				this.watchVideoTrackEnd('camera', 'camera', track);
			});
		} catch (error) { track.stop(); throw error; }
	}

	public async stopVideo(source: CallsVideoSource, videoId?: string): Promise<void> {
		const videos = [...this.localVideos].filter(([id, video]) => video.source === source && (videoId == null || id === videoId));
		for (const [id, video] of videos) {
			video.track.stop();
			video.audio?.track.stop();
			this.localVideos.delete(id);
			this.options.onLocalTrack?.(source, null, id);
		}
		await this.enqueue(async () => {
			for (const [, video] of videos) {
				if (video.audio != null) await this.closePublishedTrack(video.audio);
				await this.closePublishedTrack(video);
			}
		});
	}

	public handlePublicationClosed(publicationId: string): void {
		this.closedPublicationIds.add(publicationId);
		const wasUnmuted = !this.mic.muted;
		void this.enqueue(async () => {
			if (this.microphoneTrack?.publicationId !== publicationId) return;
			this.closedPublicationIds.delete(publicationId);
			const closedMic = this.microphoneTrack;
			this.microphoneTrack = null;
			if (wasUnmuted && !this.mic.muted) {
				this.mic.setMutedLocally(true);
				this.stopStats();
			}
			this.mic.releaseSilenceTrack();
			await this.detachLocalTrack(closedMic, false);
			if (wasUnmuted) this.options.onMicrophoneClosed?.();
		}).catch(() => undefined);
	}

	public setRole(role: 'host' | 'speaker' | 'listener'): void {
		this.role = role;
		this.credentialExpiresAt = 0;
		if (role === 'listener') {
			this.stopStats();
			const micTrack = this.microphoneTrack;
			this.microphoneTrack = null;
			this.mic.stop();
			this.mic.releaseSilenceTrack();
			const videos = [...this.localVideos.values()];
			this.stopLocalVideosLocally();
			if (micTrack != null) void this.detachLocalTrack(micTrack, false).catch(() => undefined);
			for (const video of videos) {
				if (video.audio != null) void this.detachLocalTrack(video.audio, false).catch(() => undefined);
				void this.detachLocalTrack(video, false).catch(() => undefined);
			}
		}
	}

	public async setMuted(muted: boolean): Promise<void> {
		if (this.mic.muted === muted) return;
		this.mic.setMutedLocally(muted);
		if (muted) {
			this.stopStats();
			if (this.microphoneTrack?.transceiver != null && !this.isClosed()) {
				// Keep the published sendonly transceiver alive with synthetic silence while the physical mic is stopped.
				await this.enqueue(async () => {
					if (!this.mic.muted || this.isClosed() || this.microphoneTrack?.transceiver == null) return;
					await this.microphoneTrack.transceiver.sender.replaceTrack(this.mic.acquireSilenceTrack());
				});
			}
			return;
		}
		if (this.role === 'listener' || !(this.options.canUseMicrophone ?? true) || this.isClosed()) return;
		if (this.peer == null) {
			if (this.state === 'idle' && this.generation === 0) return;
			this.mic.setMutedLocally(true);
			this.stopStats();
			throw new DOMException('No audio track', 'NotFoundError');
		}
		try {
			await this.enqueue(async () => {
				if (!this.canAcquireMicrophone() || this.peer == null) return;
				await this.replaceMicrophoneNow(this.mic.deviceId);
			});
			if (!this.mic.muted && this.localTrack == null) throw new DOMException('No audio track', 'NotFoundError');
			if (!this.mic.muted && this.peer?.connectionState === 'connected') this.startStats();
		} catch (error) {
			this.mic.setMutedLocally(true);
			this.stopStats();
			throw error;
		}
	}

	public async setNoiseSuppression(mode: CallsNoiseSuppressionMode): Promise<void> {
		if (this.mic.handle == null) { this.mic.noiseSuppression = mode; return; }
		await this.enqueue(() => this.mic.setNoiseSuppression(mode));
	}

	public async setAutoGainControl(enabled: boolean): Promise<void> {
		if (this.mic.handle == null) { this.mic.autoGainControl = enabled; return; }
		await this.enqueue(() => this.mic.setAutoGainControl(enabled));
	}

	public setInputVolume(volume: number): void { this.mic.setInputVolume(volume); }
	public setInputSensitivity(threshold: number): void { this.mic.setInputSensitivity(threshold); }

	public async switchMicrophone(deviceId?: string): Promise<void> {
		this.mic.deviceId = deviceId;
		await this.enqueue(async () => {
			if (this.role === 'listener' || !(this.options.canUseMicrophone ?? true) || this.isClosed()) return;
			if (this.mic.muted) { this.mic.stop(); return; }
			await this.replaceMicrophoneNow(deviceId);
		});
	}

	public async close(): Promise<void> {
		this.setState('leaving');
		this.peerAbort?.abort();
		this.stopStats();
		this.stopLocalVideosLocally();
		this.mic.stop();
		this.mic.releaseSilenceTrack();
		this.microphoneTrack = null;
		await this.queue;
		await this.ensureCredential().catch(() => undefined);
		for (const publicationId of this.publications) {
			await misskeyApi('calls/media/tracks/close', { ...this.mediaParams(), publicationId }).catch(() => undefined);
		}
		this.cleanupPeer(true);
		this.publications.clear();
		this.subscribedPublications.clear();
		this.setState('closed');
	}

	private canAcquireMicrophone(): boolean {
		return this.role !== 'listener' && (this.options.canUseMicrophone ?? true) && !this.mic.muted && !this.isClosed();
	}

	private mediaParams() {
		return {
			roomId: this.options.roomId,
			participantId: this.participantId!,
			connectionId: this.connectionId,
			generation: this.generation,
			operationId: crypto.randomUUID(),
			mediaCredential: this.mediaCredential!,
		};
	}

	private stopLocalVideosLocally(): void {
		for (const [id, video] of this.localVideos) {
			video.track.stop();
			video.audio?.track.stop();
			this.options.onLocalTrack?.(video.source, null, id);
		}
		this.localVideos.clear();
	}

	private async createConnection(): Promise<void> {
		if (this.isClosed()) return;
		this.cleanupPeer(false);
		this.publications.clear();
		this.setState(this.generation === 0 ? 'creating-session' : 'reconnecting');
		const session = await misskeyApi('calls/media/session/create', {
			roomId: this.options.roomId, connectionId: this.connectionId,
			expectedGeneration: this.generation || undefined, replaceExisting: this.options.replaceExisting ?? false, operationId: crypto.randomUUID(),
		});
		if (this.isClosed()) return;
		this.generation = session.generation;
		this.participantId = session.participantId;
		this.mediaCredential = session.mediaCredential;
		this.credentialExpiresAt = Date.parse(session.credentialExpiresAt);
		const turn = await misskeyApi('calls/media/turn-credentials', { roomId: this.options.roomId }).catch(() => null);
		if (this.isClosed()) return;

		const peer = new RTCPeerConnection({ iceServers: turn?.iceServers ?? [{ urls: ['stun:stun.cloudflare.com:3478'] }], bundlePolicy: 'max-bundle' });
		this.peer = peer;
		this.peerAbort = new AbortController();
		if (turn != null) this.scheduleTurnRefresh(Date.parse(turn.expiresAt));
		peer.addEventListener('track', event => this.deliverRemoteTrack(event.transceiver.mid, event.track));
		peer.addEventListener('connectionstatechange', () => this.onConnectionStateChange(peer));

		if (session.sessionDescription != null) {
			await this.applyNegotiation(peer, { sessionDescription: session.sessionDescription, requiresImmediateRenegotiation: false });
		}
		const publishedLocal = await this.republishLocalTracks();
		const subscribed = await this.reconcileNow();
		if (publishedLocal || subscribed) {
			await this.waitUntilConnected(peer);
			if (publishedLocal) await this.activateLocalTracks(peer);
			if (this.peer === peer) { this.setState('connected'); this.startStats(); }
		} else if (this.peer === peer) {
			this.setState('connected');
		}
		if (this.peer === peer) this.options.onReady?.();
	}

	private async republishLocalTracks(): Promise<boolean> {
		let published = false;
		if (this.localTrack != null && this.localTrack.readyState !== 'ended') {
			this.setState('negotiating');
			published = await this.publishLocalMicrophone(false);
		}
		for (const video of this.localVideos.values()) {
			video.publicationId = undefined;
			video.transceiver = undefined;
			if (video.audio != null) {
				video.audio.publicationId = undefined;
				video.audio.transceiver = undefined;
			}
			if (video.track.readyState === 'ended') continue;
			await this.publishTrack(video.source, video, undefined, false);
			if (video.publicationId == null) continue;
			published = true;
			if (video.audio != null && video.audio.track.readyState !== 'ended') {
				await this.publishTrack('screen', video.audio, video.publicationId, false);
			}
		}
		return published;
	}

	private async activateLocalTracks(peer: RTCPeerConnection): Promise<void> {
		const locals: CallsLocalTrack[] = [
			...(this.microphoneTrack != null ? [this.microphoneTrack] : []),
			...[...this.localVideos.values()].flatMap(video => video.audio != null ? [video, video.audio] : [video]),
		];
		for (const local of locals) {
			if (this.peer !== peer || this.isClosed()) return;
			await this.activateTrack(peer, local);
		}
	}

	private async activateTrack(peer: RTCPeerConnection, local: CallsLocalTrack): Promise<void> {
		if (local.publicationId == null || local.transceiver == null) return;
		await this.waitForOutboundRtp(peer, local.transceiver);
		if (this.peer !== peer || this.isClosed()) return;
		await this.ensureCredential();
		await misskeyApi('calls/media/tracks/activate', { ...this.mediaParams(), publicationId: local.publicationId });
	}

	private watchVideoTrackEnd(id: string, source: CallsVideoSource, track: MediaStreamTrack): void {
		track.addEventListener('ended', () => {
			if (this.localVideos.get(id)?.track === track) void this.stopVideo(source, id).catch(error => this.options.onError?.(error));
		}, { once: true });
	}

	private onConnectionStateChange(peer: RTCPeerConnection): void {
		if (peer !== this.peer) return;
		if (peer.connectionState === 'connected') {
			if (this.reconnectTimer != null) window.clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
			if (this.reconnectStartedAt !== 0) this.recoveryTimeMs = performance.now() - this.reconnectStartedAt;
			this.setState('connected');
			this.startStats();
		} else if (peer.connectionState === 'failed') {
			this.scheduleReconnect('failed');
		} else if (peer.connectionState === 'disconnected') {
			if (this.reconnectTimer != null) window.clearTimeout(this.reconnectTimer);
			this.reconnectTimer = window.setTimeout(() => this.scheduleReconnect('disconnected'), 5000);
		}
	}

	private async publishLocalMicrophone(activate = true): Promise<boolean> {
		if (this.localTrack == null) return false;
		const micTrack: CallsLocalTrack = { track: this.localTrack };
		await this.publishTrack('microphone', micTrack, undefined, activate);
		if (micTrack.publicationId == null) return false;
		if (this.closedPublicationIds.delete(micTrack.publicationId)) {
			this.mic.setMutedLocally(true);
			this.stopStats();
			this.mic.releaseSilenceTrack();
			await this.detachLocalTrack(micTrack, false);
			this.options.onMicrophoneClosed?.();
			return false;
		}
		this.microphoneTrack = micTrack;
		return true;
	}

	private deliverRemoteTrack(mid: string | null, track: MediaStreamTrack): void {
		const publication = this.remotePublications.get(mid ?? '');
		if (publication == null || this.receivedRemoteTracks.get(publication.id) === track) return;
		this.receivedRemoteTracks.set(publication.id, track);
		this.options.onRemoteTrack?.(track, publication);
	}

	private releaseTransceiver(transceiver: RTCRtpTransceiver | undefined): void {
		if (transceiver == null) return;
		// Under max-bundle, stopping MID 0 (the BUNDLE-tag) tears down the shared ICE/DTLS transport.
		if (transceiver.mid === '0') transceiver.direction = 'inactive';
		else transceiver.stop();
	}

	private async detachLocalTrack(media: CallsLocalTrack, stopTrack = true, keepPublicationId = false): Promise<void> {
		if (stopTrack) media.track.stop();
		await media.transceiver?.sender.replaceTrack(null);
		this.releaseTransceiver(media.transceiver);
		media.transceiver = undefined;
		if (!keepPublicationId && media.publicationId != null) this.publications.delete(media.publicationId);
		media.publicationId = undefined;
	}

	private async reconcileNow(): Promise<boolean> {
		const peer = this.peer;
		if (peer == null || this.generation === 0 || this.isClosed()) return false;
		if (this.subscribeRetryTimer != null) {
			window.clearTimeout(this.subscribeRetryTimer);
			this.subscribeRetryTimer = null;
		}
		await this.ensureCredential();
		const authoritative = await misskeyApi('calls/media/reconcile', { roomId: this.options.roomId });
		if (this.peer !== peer || this.isClosed()) return false;

		await this.pruneRevokedLocalVideos(new Set(authoritative.publications.filter(p => p.participantId === this.participantId).map(p => p.id)));
		const remoteIds = this.pruneAndDiffRemotePublications(new Set(authoritative.publications.filter(p => p.participantId !== this.participantId).map(p => p.id)));
		if (remoteIds.length === 0) {
			this.subscribeRetryAttempt = 0;
			return false;
		}
		const subscribedAny = await this.subscribeRemotePublications(peer, remoteIds, authoritative.publications);
		const stillMissing = remoteIds.some(id => !this.subscribedPublications.has(id));
		if (!stillMissing) {
			this.subscribeRetryAttempt = 0;
		} else if (this.peer === peer && !this.isClosed() && this.subscribeRetryAttempt < 2) {
			const delay = this.subscribeRetryAttempt === 0 ? 500 : 1_500;
			this.subscribeRetryAttempt += 1;
			this.subscribeRetryTimer = window.setTimeout(() => {
				this.subscribeRetryTimer = null;
				// Retry subscription on the same peer without forcing immediate reconnect during transient ICE disconnection.
				void this.enqueue(async () => {
					if (this.peer !== peer || this.isClosed() || peer.iceConnectionState === 'disconnected') return;
					await this.reconcileNow();
				}).catch(() => undefined);
			}, delay);
		}
		return subscribedAny;
	}

	private async pruneRevokedLocalVideos(ownIds: Set<string>): Promise<void> {
		for (const [id, video] of this.localVideos) {
			if (video.audio?.publicationId != null && !ownIds.has(video.audio.publicationId)) {
				await this.detachLocalTrack(video.audio);
				video.audio = undefined;
			}
			if (video.publicationId == null || ownIds.has(video.publicationId)) continue;
			this.localVideos.delete(id);
			this.options.onLocalTrack?.(video.source, null, id);
			await this.detachLocalTrack(video);
			if (video.audio != null) await this.detachLocalTrack(video.audio);
		}
	}

	private pruneAndDiffRemotePublications(remoteIds: Set<string>): string[] {
		for (const publicationId of this.subscribedPublications) {
			if (remoteIds.has(publicationId)) continue;
			this.subscribedPublications.delete(publicationId);
			this.receivedRemoteTracks.delete(publicationId);
			for (const [mid, publication] of this.remotePublications) {
				if (publication.id === publicationId) this.remotePublications.delete(mid);
			}
			this.options.onRemoteRemoved?.(publicationId);
		}
		return [...remoteIds].filter(id => !this.subscribedPublications.has(id));
	}

	private async subscribeRemotePublications(peer: RTCPeerConnection, remoteIds: string[], publications: CallsRemotePublication[]): Promise<boolean> {
		let subscribedAny = false;
		// The subscribe API accepts at most 64 publications per request.
		for (let offset = 0; offset < remoteIds.length; offset += 64) {
			const negotiation = await misskeyApi('calls/media/tracks/subscribe', { ...this.mediaParams(), publicationIds: remoteIds.slice(offset, offset + 64) });
			if (this.peer !== peer || this.isClosed()) return subscribedAny;
			const previousByMid = new Map<string, CallsRemotePublication | undefined>();
			for (const sub of negotiation.subscriptions ?? []) {
				const publication = publications.find(item => item.id === sub.publicationId);
				if (publication == null) continue;
				const previous = this.remotePublications.get(sub.mid);
				previousByMid.set(sub.mid, previous);
				if (previous != null && previous.id !== publication.id) {
					this.receivedRemoteTracks.delete(previous.id);
					this.options.onRemoteRemoved?.(previous.id);
				}
				this.remotePublications.set(sub.mid, publication);
			}
			try {
				await this.applyNegotiation(peer, negotiation);
			} catch (error) {
				for (const [mid, prev] of previousByMid) {
					if (prev == null) this.remotePublications.delete(mid);
					else this.remotePublications.set(mid, prev);
				}
				throw error;
			}
			for (const transceiver of peer.getTransceivers()) this.deliverRemoteTrack(transceiver.mid, transceiver.receiver.track);
			for (const sub of negotiation.subscriptions ?? []) { this.subscribedPublications.add(sub.publicationId); subscribedAny = true; }
		}
		return subscribedAny;
	}

	private async applyNegotiation(peer: RTCPeerConnection, negotiation: CallsNegotiation, depth = 0): Promise<void> {
		if (this.peer !== peer || negotiation.sessionDescription == null) return;
		if (depth > 5) throw new Error('Too many consecutive renegotiations');
		const description = {
			type: negotiation.sessionDescription.type,
			sdp: sanitizeCallsRemoteSdp(negotiation.sessionDescription.sdp),
		};
		await peer.setRemoteDescription(description);
		if (negotiation.sessionDescription.type !== 'offer') return;
		try {
			await this.ensureCredential();
			const answer = await peer.createAnswer();
			await peer.setLocalDescription(answer);
			await waitForCallsIceGathering(peer, this.peerAbort?.signal);
			if (this.peer !== peer || this.isClosed()) return;
			const result = await misskeyApi('calls/media/renegotiate', {
				...this.mediaParams(), sessionDescription: { type: 'answer', sdp: peer.localDescription?.sdp ?? answer.sdp ?? '' },
			});
			if (result.sessionDescription != null) await this.applyNegotiation(peer, result, depth + 1);
		} catch (error) {
			if (this.peer === peer && peer.signalingState === 'have-remote-offer') {
				await peer.setRemoteDescription({ type: 'rollback' }).catch(() => undefined);
			}
			throw error;
		}
	}

	private async waitUntilConnected(peer: RTCPeerConnection): Promise<void> {
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			if (this.isClosed() || peer !== this.peer) throw new DOMException('Calls media operation was replaced', 'AbortError');
			if (peer.connectionState === 'failed') throw new Error('Calls media connection failed');
			if (peer.connectionState === 'connected') return;
			await new Promise(resolve => window.setTimeout(resolve, 250));
		}
		throw new Error('Calls media connection timed out');
	}

	private async publishTrack(source: CallsMediaSource, local: CallsLocalTrack, screenPublicationId?: string, activate = true): Promise<void> {
		const peer = this.peer;
		if (peer == null || this.isClosed() || local.track.readyState === 'ended') return;
		await this.ensureCredential();
		const transceiver = peer.addTransceiver(local.track, { direction: 'sendonly' });
		local.transceiver = transceiver;
		let publishedId: string | null = null;
		try {
			applyCallsCodecPreferences(transceiver, local.track.kind);
			const offer = await peer.createOffer();
			await peer.setLocalDescription(offer);
			await waitForCallsIceGathering(peer, this.peerAbort?.signal);
			if (this.peer !== peer || this.isClosed()) {
				await this.abortLocalOffer(peer, transceiver, local);
				return;
			}
			if (transceiver.mid == null) throw new Error('Transceiver mid was not assigned after setLocalDescription');
			const result = await misskeyApi('calls/media/tracks/publish', {
				...this.mediaParams(),
				...(source === 'microphone' ? {} : { mediaSource: source }),
				...(screenPublicationId == null ? {} : { screenPublicationId }),
				mid: transceiver.mid, sessionDescription: { type: 'offer', sdp: peer.localDescription?.sdp ?? offer.sdp ?? '' },
			});
			publishedId = result.publicationId;
			local.publicationId = result.publicationId;
			this.publications.add(result.publicationId);
			if (this.peer !== peer || this.isClosed()) return;
			await this.applyNegotiation(peer, result.negotiation);
			if (!activate || this.peer !== peer || this.isClosed()) return;
			if (peer.connectionState !== 'connected') await this.waitUntilConnected(peer);
			await this.activateTrack(peer, local);
		} catch (error) {
			if (publishedId != null) {
				this.publications.delete(publishedId);
				if (!this.isClosed() && this.participantId != null && this.mediaCredential != null) {
					void misskeyApi('calls/media/tracks/close', { ...this.mediaParams(), publicationId: publishedId }).catch(() => undefined);
				}
			}
			await this.abortLocalOffer(peer, transceiver, local);
			throw error;
		}
	}

	private async waitForOutboundRtp(peer: RTCPeerConnection, transceiver: RTCRtpTransceiver): Promise<void> {
		if (typeof transceiver.sender?.getStats !== 'function') return;
		const deadline = Date.now() + 1_500;
		while (Date.now() < deadline) {
			if (this.isClosed() || peer !== this.peer) return;
			const report = await transceiver.sender.getStats().catch(() => null);
			let sent = false;
			report?.forEach(stat => {
				if (stat.type === 'outbound-rtp' && typeof stat.packetsSent === 'number' && stat.packetsSent > 0) sent = true;
			});
			if (sent) return;
			await new Promise(resolve => window.setTimeout(resolve, 50));
		}
	}

	private async abortLocalOffer(peer: RTCPeerConnection, transceiver: RTCRtpTransceiver, local: CallsLocalTrack): Promise<void> {
		if (peer.signalingState === 'have-local-offer') await peer.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
		this.releaseTransceiver(transceiver);
		local.transceiver = undefined;
		local.publicationId = undefined;
	}

	private async closePublishedTrack(media: CallsLocalTrack): Promise<void> {
		const publicationId = media.publicationId;
		// Keep publicationId in this.publications until server close succeeds so close() can retry on transient errors.
		await this.detachLocalTrack(media, false, publicationId != null);
		if (publicationId == null || this.isClosed()) return;
		await this.ensureCredential();
		await misskeyApi('calls/media/tracks/close', { ...this.mediaParams(), publicationId });
		this.publications.delete(publicationId);
	}

	private async replaceMicrophoneNow(deviceId?: string): Promise<void> {
		if (!this.canAcquireMicrophone()) return;
		const previous = this.mic.handle;
		const next = await this.mic.acquire(deviceId, () => this.isClosed());
		if (this.mic.muted || this.isClosed()) { this.mic.disposeHandle(next); return; }
		this.mic.activate(next);
		try {
			if (this.peer != null) {
				if (this.microphoneTrack?.transceiver != null) {
					await this.microphoneTrack.transceiver.sender.replaceTrack(next.outputTrack);
					this.microphoneTrack.track = next.outputTrack;
					this.mic.releaseSilenceTrack();
				} else {
					await this.publishLocalMicrophone();
					this.setState('connected');
				}
			}
		} catch (error) {
			this.mic.disposeHandle(next);
			if (this.mic.muted || this.isClosed()) {
				this.mic.disposeHandle(previous);
				this.mic.stop();
				throw error;
			}
			await this.mic.restore(previous);
			await this.microphoneTrack?.transceiver?.sender.replaceTrack(previous?.outputTrack ?? this.mic.acquireSilenceTrack());
			throw error;
		}
		this.mic.disposeHandle(previous);
	}

	private async recoverFromDeviceLoss(): Promise<void> {
		if (this.role === 'listener' || !(this.options.canUseMicrophone ?? true) || this.isClosed()) return;
		if (this.mic.muted) { this.mic.stop(); return; }
		try { await this.switchMicrophone(); } catch (error) {
			this.fail(error instanceof DOMException ? normalizeCallsMediaError(error) : 'hardware-failure');
		}
	}

	private isClosed(): boolean { return this.state === 'leaving' || this.state === 'closed'; }

	private scheduleReconnect(reason: Exclude<CallsNormalizedStats['reconnectReason'], null>): Promise<void> {
		if (this.isClosed()) return Promise.resolve();
		if (this.reconnectPromise != null) return this.reconnectPromise;
		this.reconnectReason = reason;
		this.reconnectStartedAt = performance.now();
		this.recoveryTimeMs = null;
		this.setState('reconnecting');
		this.reconnectPromise = this.enqueue(() => this.createConnection()).catch(error => {
			console.error('[Calls] Media reconnection failed', error);
			if (!this.isClosed()) this.fail('negotiation-failed');
		}).finally(() => { this.reconnectPromise = null; });
		return this.reconnectPromise;
	}

	private async ensureCredential(): Promise<void> {
		if (this.mediaCredential == null || this.participantId == null) throw new Error('Calls media credential is not initialized');
		if (Date.now() < this.credentialExpiresAt - 60_000) return;
		const refreshed = await misskeyApi('calls/media/credential/refresh', this.mediaParams());
		this.mediaCredential = refreshed.mediaCredential;
		this.credentialExpiresAt = Date.parse(refreshed.credentialExpiresAt);
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(operation, operation);
		this.queue = result.then(() => undefined, () => undefined);
		return result;
	}

	private scheduleTurnRefresh(expiresAt: number): void {
		if (this.turnRefreshTimer != null) window.clearTimeout(this.turnRefreshTimer);
		const delay = Math.max(1_000, expiresAt - Date.now() - 60_000);
		this.turnRefreshTimer = window.setTimeout(() => {
			void this.refreshTurnCredentials().catch(() => {
				if (this.peer == null || this.isClosed()) return;
				this.turnRefreshTimer = window.setTimeout(() => void this.refreshTurnCredentials().catch(() => undefined), 15_000);
			});
		}, delay);
	}

	private async refreshTurnCredentials(): Promise<void> {
		if (this.peer == null || this.isClosed()) return;
		const turn = await misskeyApi('calls/media/turn-credentials', { roomId: this.options.roomId });
		if (this.peer == null || this.isClosed()) return;
		this.peer.setConfiguration({ ...this.peer.getConfiguration(), iceServers: turn.iceServers });
		this.scheduleTurnRefresh(Date.parse(turn.expiresAt));
	}

	private startStats(): void {
		if (this.statsTimer != null || this.mic.muted || this.localTrack == null || this.options.onStats == null) return;
		this.lastStatsBytes = 0;
		this.lastStatsAt = performance.now();
		this.statsTimer = window.setInterval(() => void this.sampleStats(), 500);
	}

	private stopStats(): void {
		if (this.statsTimer != null) window.clearInterval(this.statsTimer);
		this.statsTimer = null;
		this.speaking = false;
	}

	private async sampleStats(): Promise<void> {
		if (this.peer == null || this.mic.muted || this.localTrack == null) return;
		const now = performance.now();
		const report = await this.peer.getStats();
		if (this.mic.muted || this.isClosed()) return;
		const normalized = normalizeCallsStats(report, this.lastStatsBytes, Math.max((now - this.lastStatsAt) / 1000, 0.001), { reason: this.reconnectReason, recoveryTimeMs: this.recoveryTimeMs });
		this.lastStatsAt = now;
		this.lastStatsBytes = sumCallsStatsBytes(report);
		this.speaking = !this.speaking && (normalized.audioLevel ?? 0) >= 0.03 ? true : this.speaking && (normalized.audioLevel ?? 0) > 0.015;
		this.options.onStats?.(normalized, this.speaking);
		if (this.recoveryTimeMs != null) { this.reconnectReason = null; this.reconnectStartedAt = 0; this.recoveryTimeMs = null; }
	}

	private cleanupPeer(stopTrack: boolean): void {
		if (this.reconnectTimer != null) window.clearTimeout(this.reconnectTimer);
		if (this.subscribeRetryTimer != null) window.clearTimeout(this.subscribeRetryTimer);
		if (this.turnRefreshTimer != null) window.clearTimeout(this.turnRefreshTimer);
		this.stopStats();
		this.reconnectTimer = null;
		this.subscribeRetryTimer = null;
		this.subscribeRetryAttempt = 0;
		this.turnRefreshTimer = null;
		this.closedPublicationIds.clear();
		this.mic.cancelAcquisition();
		this.peerAbort?.abort();
		this.peerAbort = null;
		this.peer?.close();
		this.peer = null;
		this.microphoneTrack = null;
		this.subscribedPublications.clear();
		for (const publication of this.remotePublications.values()) this.options.onRemoteRemoved?.(publication.id);
		this.remotePublications.clear();
		this.receivedRemoteTracks.clear();
		if (stopTrack) {
			this.stopLocalVideosLocally();
			this.mic.stop();
		}
		this.mic.releaseSilenceTrack();
	}

	private setState(state: CallsMediaState): void { this.state = state; this.failure = null; this.options.onState?.(state, null); }
	private fail(failure: CallsMediaFailure): void { this.state = 'failed'; this.failure = failure; this.options.onState?.('failed', failure); }
}
