/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { normalizeCallsMediaError, normalizeCallsStats, preferOpus, sanitizeCallsRemoteSdp, waitForCallsIceGathering } from '@/utility/calls-media-core.js';

describe('Calls media browser contract', () => {
	test('prefers Opus without removing RED, FEC, or auxiliary codecs', () => {
		const codecs = [
			{ mimeType: 'audio/red', clockRate: 48000 },
			{ mimeType: 'audio/PCMU', clockRate: 8000 },
			{ mimeType: 'audio/opus', clockRate: 48000 },
			{ mimeType: 'audio/CN', clockRate: 32000 },
		];
		const preferred = preferOpus(codecs);
		expect(preferred[0]?.mimeType).toBe('audio/opus');
		expect(new Set(preferred.map(codec => codec.mimeType))).toEqual(new Set(codecs.map(codec => codec.mimeType)));
	});

	test.each([
		['NotAllowedError', 'permission-denied'],
		['NotFoundError', 'device-not-found'],
		['OverconstrainedError', 'constraint-mismatch'],
		['NotReadableError', 'hardware-failure'],
		['TimeoutError', 'permission-pending'],
	] as const)('normalizes %s', (name, expected) => {
		expect(normalizeCallsMediaError(new DOMException('test', name))).toBe(expected);
	});

	test('normalizes stats fields shared by Chrome and Firefox without candidate addresses', () => {
		const values = [
			{ type: 'codec', mimeType: 'audio/opus' },
			{ type: 'local-candidate', candidateType: 'relay', protocol: 'udp', address: '192.0.2.1' },
			{ type: 'outbound-rtp', bytesSent: 2000, packetsLost: 2 },
			{ type: 'remote-inbound-rtp', roundTripTime: 0.08, jitter: 0.01 },
			{ type: 'media-source', audioLevel: 0.2 },
		];
		const report = { forEach(callback: (value: Record<string, unknown>) => void) { values.forEach(callback); } };

		expect(normalizeCallsStats(report, 1000, 1)).toEqual({
			codec: 'audio/opus', candidateType: 'relay', protocol: 'udp', bitrate: 8000,
			packetsLost: 2, jitter: null, roundTripTime: 0.08, audioLevel: 0.2,
			reconnectReason: null, recoveryTimeMs: null,
		});
		expect(normalizeCallsStats(report)).not.toHaveProperty('address');
	});

	test('attaches normalized reconnect cause and recovery duration without raw network data', () => {
		const report = { forEach() {} };
		expect(normalizeCallsStats(report, 0, 1, { reason: 'disconnected', recoveryTimeMs: 1234 })).toMatchObject({ reconnectReason: 'disconnected', recoveryTimeMs: 1234 });
	});

	test('ignores inbound-rtp audioLevel so remote speech does not trigger local speaking detection', () => {
		const values = [
			{ type: 'media-source', kind: 'audio', audioLevel: 0.001 },
			{ type: 'inbound-rtp', kind: 'audio', bytesReceived: 4000, audioLevel: 0.85 },
		];
		const report = { forEach(callback: (value: Record<string, unknown>) => void) { values.forEach(callback); } };
		expect(normalizeCallsStats(report).audioLevel).toBe(0.001);
	});

	test('strips a=extmap lines only from a=inactive m-sections in remote SDP offers and answers', () => {
		const sdp = [
			'v=0',
			'a=group:BUNDLE 0 1',
			'm=video 9 UDP/TLS/RTP/SAVPF 96',
			'a=mid:0',
			'a=inactive',
			'a=extmap:1 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
			'a=extmap:2 urn:ietf:params:rtp-hdrext:sdes:mid',
			'm=audio 9 UDP/TLS/RTP/SAVPF 111',
			'a=mid:1',
			'a=recvonly',
			'a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time',
			'',
		].join('\r\n');
		const sanitized = sanitizeCallsRemoteSdp(sdp);
		expect(sanitized).not.toContain('a=extmap:1 ');
		expect(sanitized).not.toContain('urn:ietf:params:rtp-hdrext:sdes:mid');
		expect(sanitized).toContain('a=mid:0\r\na=inactive\r\nm=audio');
		expect(sanitized).toContain('a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time');
	});

	test('waitForCallsIceGathering uses 500ms grace for STUN/relay and 1500ms fallback grace when TURN is configured but only srflx arrives', async () => {
		vi.useFakeTimers();
		try {
			const makePeer = (iceServers: RTCIceServer[]) => {
				const peer = Object.assign(new EventTarget(), {
					iceGatheringState: 'gathering',
					iceConnectionState: 'new',
					getConfiguration: () => ({ iceServers }),
				}) as unknown as RTCPeerConnection;
				return peer;
			};

			// STUN-only: 500ms grace after first candidate.
			const stunPeer = makePeer([{ urls: 'stun:stun.cloudflare.com:3478' }]);
			let stunDone = false;
			void waitForCallsIceGathering(stunPeer).then(() => { stunDone = true; });
			stunPeer.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { type: 'srflx', candidate: 'typ srflx' } }));
			await vi.advanceTimersByTimeAsync(499);
			expect(stunDone).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(stunDone).toBe(true);

			// TURN configured, only srflx arrives: finishes at 1500ms instead of 4000ms.
			const turnFallbackPeer = makePeer([{ urls: 'turns:turn.cloudflare.com:5349' }]);
			let fallbackDone = false;
			void waitForCallsIceGathering(turnFallbackPeer).then(() => { fallbackDone = true; });
			turnFallbackPeer.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { type: 'srflx', candidate: 'typ srflx' } }));
			await vi.advanceTimersByTimeAsync(1_499);
			expect(fallbackDone).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(fallbackDone).toBe(true);

			// TURN configured, relay arrives: finishes at 500ms.
			const turnRelayPeer = makePeer([{ urls: 'turns:turn.cloudflare.com:5349' }]);
			let relayDone = false;
			void waitForCallsIceGathering(turnRelayPeer).then(() => { relayDone = true; });
			turnRelayPeer.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { type: 'relay', candidate: 'typ relay' } }));
			await vi.advanceTimersByTimeAsync(500);
			expect(relayDone).toBe(true);

			// TURN configured, srflx arrives at 0ms then relay arrives at 1001ms: fallback timer is cleared so relay gets its full 500ms grace (1501ms).
			const srflxThenRelayPeer = makePeer([{ urls: 'turns:turn.cloudflare.com:5349' }]);
			let srflxRelayDone = false;
			void waitForCallsIceGathering(srflxThenRelayPeer).then(() => { srflxRelayDone = true; });
			srflxThenRelayPeer.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { type: 'srflx', candidate: 'typ srflx' } }));
			await vi.advanceTimersByTimeAsync(1_001);
			srflxThenRelayPeer.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { type: 'relay', candidate: 'typ relay' } }));
			await vi.advanceTimersByTimeAsync(499);
			expect(srflxRelayDone).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(srflxRelayDone).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});
