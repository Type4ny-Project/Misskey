/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { normalizeCallsMediaError, normalizeCallsStats, preferOpus, sanitizeCallsRemoteAnswerSdp } from '@/utility/calls-media-core.js';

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

	test('strips a=extmap lines only from a=inactive m-sections in remote SDP answers', () => {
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
		const sanitized = sanitizeCallsRemoteAnswerSdp(sdp);
		expect(sanitized).not.toContain('a=extmap:1 ');
		expect(sanitized).not.toContain('urn:ietf:params:rtp-hdrext:sdes:mid');
		expect(sanitized).toContain('a=mid:0\r\na=inactive\r\nm=audio');
		expect(sanitized).toContain('a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time');
	});
});
