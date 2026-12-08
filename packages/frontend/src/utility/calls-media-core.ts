/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { CallsMediaFailure, CallsVideoQuality } from './calls-media.js';

export function detectCallsMediaCapabilities() {
	return {
		secureContext: window.isSecureContext,
		getUserMedia: typeof navigator.mediaDevices?.getUserMedia === 'function',
		peerConnection: typeof window.RTCPeerConnection === 'function',
		transceiver: typeof window.RTCPeerConnection === 'function' && 'addTransceiver' in RTCPeerConnection.prototype,
		replaceTrack: typeof window.RTCRtpSender === 'function' && 'replaceTrack' in RTCRtpSender.prototype,
	};
}

export function normalizeCallsMediaError(error: unknown): CallsMediaFailure {
	if (!(error instanceof DOMException)) return 'hardware-failure';
	if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return 'permission-denied';
	if (error.name === 'NotFoundError') return 'device-not-found';
	if (error.name === 'OverconstrainedError') return 'constraint-mismatch';
	if (error.name === 'TimeoutError') return 'permission-pending';
	return 'hardware-failure';
}

export function preferOpus<T extends { mimeType: string }>(codecs: T[]): T[] {
	return [...codecs].sort((left, right) => Number(right.mimeType.toLowerCase() === 'audio/opus') - Number(left.mimeType.toLowerCase() === 'audio/opus'));
}

export function callsVideoConstraints(quality: CallsVideoQuality): MediaTrackConstraints {
	if (quality.height === 'source') return { frameRate: { ideal: quality.frameRate, max: quality.frameRate } };
	const width = { 480: 854, 720: 1280, 1080: 1920, 1440: 2560, 2160: 3840 }[quality.height];
	return { width: { ideal: width, max: width }, height: { ideal: quality.height, max: quality.height }, frameRate: { ideal: quality.frameRate, max: quality.frameRate } };
}

export function sanitizeCallsRemoteSdp(sdp: string): string {
	// Cloudflare Realtime SFU may renumber a=extmap IDs to 1..4 on a=inactive video sections,
	// violating RFC 8285 and colliding with active BUNDLE MIDs in Chromium.
	const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
	const sections = sdp.split(/(?=^m=)/m);
	return sections.map((section, index) => {
		if (index === 0) return section;
		const lines = section.split(/\r?\n/);
		if (!lines.some(line => line === 'a=inactive')) return section;
		return lines.filter(line => !line.startsWith('a=extmap:')).join(lineEnding);
	}).join('');
}

export function applyCallsCodecPreferences(transceiver: RTCRtpTransceiver, kind: string): void {
	if (typeof transceiver.setCodecPreferences !== 'function') return;
	if (kind === 'audio') {
		const capabilities = (typeof RTCRtpSender !== 'undefined' ? RTCRtpSender.getCapabilities?.('audio') : undefined)
			?? (typeof RTCRtpReceiver !== 'undefined' ? RTCRtpReceiver.getCapabilities?.('audio') : undefined);
		if (capabilities != null && capabilities.codecs.length > 0) transceiver.setCodecPreferences(preferOpus(capabilities.codecs));
		return;
	}
	const codecs = (typeof RTCRtpSender !== 'undefined' ? RTCRtpSender.getCapabilities?.('video') : undefined)?.codecs
		.filter(codec => ['video/vp8', 'video/rtx'].includes(codec.mimeType.toLowerCase()));
	if (codecs?.some(codec => codec.mimeType.toLowerCase() === 'video/vp8')) transceiver.setCodecPreferences(codecs);
}

export function waitForCallsIceGathering(peer: RTCPeerConnection, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted || peer.iceGatheringState == null || peer.iceGatheringState === 'complete') return Promise.resolve();
	if (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed') return Promise.resolve();
	const iceServers = peer.getConfiguration?.().iceServers ?? [];
	const hasTurn = iceServers.some(server => (Array.isArray(server.urls) ? server.urls : [server.urls]).some(url => /^turns?:/i.test(url)));
	return new Promise<void>(resolve => {
		let graceTimer: number | null = null;
		let fallbackGraceTimer: number | null = null;
		let maxTimer = 0;
		const finish = () => {
			window.clearTimeout(maxTimer);
			if (graceTimer != null) window.clearTimeout(graceTimer);
			if (fallbackGraceTimer != null) window.clearTimeout(fallbackGraceTimer);
			peer.removeEventListener('icegatheringstatechange', onState);
			peer.removeEventListener('icecandidate', onCandidate);
			signal?.removeEventListener('abort', finish);
			resolve();
		};
		const onState = () => { if (peer.iceGatheringState === 'complete') finish(); };
		const onCandidate = (event: RTCPeerConnectionIceEvent) => {
			if (event.candidate == null) {
				finish();
				return;
			}
			// When TURN is configured, wait briefly for a relay candidate, but fall back after srflx so unreachable TURN does not stall 4s.
			const isRelay = event.candidate.type === 'relay' || /\btyp relay\b/.test(event.candidate.candidate);
			const isSrflx = event.candidate.type === 'srflx' || /\btyp srflx\b/.test(event.candidate.candidate);
			if (isRelay && fallbackGraceTimer != null) {
				window.clearTimeout(fallbackGraceTimer);
				fallbackGraceTimer = null;
			}
			if ((!hasTurn || isRelay) && graceTimer == null) graceTimer = window.setTimeout(finish, 500);
			else if (hasTurn && isSrflx && graceTimer == null && fallbackGraceTimer == null) fallbackGraceTimer = window.setTimeout(finish, 1_500);
		};
		maxTimer = window.setTimeout(finish, hasTurn ? 4_000 : 2_500);
		peer.addEventListener('icegatheringstatechange', onState);
		peer.addEventListener('icecandidate', onCandidate);
		signal?.addEventListener('abort', finish, { once: true });
	});
}

export type CallsNormalizedStats = {
	codec: string | null;
	candidateType: string | null;
	protocol: string | null;
	bitrate: number | null;
	packetsLost: number | null;
	jitter: number | null;
	roundTripTime: number | null;
	audioLevel: number | null;
	reconnectReason: 'failed' | 'disconnected' | 'stale-generation' | null;
	recoveryTimeMs: number | null;
};

export function sumCallsStatsBytes(report: { forEach(callback: (value: Record<string, unknown>) => void): void }): number {
	let bytes = 0;
	report.forEach(value => {
		if (value.type === 'inbound-rtp' && typeof value.bytesReceived === 'number') bytes += value.bytesReceived;
		if (value.type === 'outbound-rtp' && typeof value.bytesSent === 'number') bytes += value.bytesSent;
	});
	return bytes;
}

export function normalizeCallsStats(
	report: { forEach(callback: (value: Record<string, unknown>) => void): void },
	previousBytes = 0,
	elapsedSeconds = 1,
	reconnect?: { reason: CallsNormalizedStats['reconnectReason']; recoveryTimeMs: number | null },
): CallsNormalizedStats {
	const stats: CallsNormalizedStats = { codec: null, candidateType: null, protocol: null, bitrate: null, packetsLost: null, jitter: null, roundTripTime: null, audioLevel: null, reconnectReason: reconnect?.reason ?? null, recoveryTimeMs: reconnect?.recoveryTimeMs ?? null };
	let bytes = 0;
	let fallbackAudioLevel: number | null = null;
	report.forEach(value => {
		if (value.type === 'codec' && typeof value.mimeType === 'string' && (stats.codec == null || value.mimeType.toLowerCase() === 'audio/opus')) stats.codec = value.mimeType;
		if (value.type === 'local-candidate' && typeof value.candidateType === 'string') {
			stats.candidateType = value.candidateType;
			stats.protocol = typeof value.protocol === 'string' ? value.protocol : null;
		}
		if (value.type === 'inbound-rtp' || value.type === 'outbound-rtp') {
			if (typeof value.bytesReceived === 'number') bytes += value.bytesReceived;
			if (typeof value.bytesSent === 'number') bytes += value.bytesSent;
			if (typeof value.packetsLost === 'number') stats.packetsLost = (stats.packetsLost ?? 0) + value.packetsLost;
			if (typeof value.jitter === 'number') stats.jitter = stats.jitter == null ? value.jitter : Math.max(stats.jitter, value.jitter);
			if (typeof value.roundTripTime === 'number') stats.roundTripTime = value.roundTripTime;
			if (value.type === 'outbound-rtp' && typeof value.audioLevel === 'number') fallbackAudioLevel = value.audioLevel;
		}
		if (value.type === 'media-source' && (value.kind == null || value.kind === 'audio') && typeof value.audioLevel === 'number') stats.audioLevel = value.audioLevel;
		if (value.type === 'track' && value.remoteSource !== true && typeof value.audioLevel === 'number') fallbackAudioLevel = value.audioLevel;
		if (value.type === 'remote-inbound-rtp' && typeof value.roundTripTime === 'number') stats.roundTripTime = value.roundTripTime;
	});
	stats.audioLevel ??= fallbackAudioLevel;
	if (elapsedSeconds > 0 && bytes >= previousBytes) stats.bitrate = ((bytes - previousBytes) * 8) / elapsedSeconds;
	return stats;
}
