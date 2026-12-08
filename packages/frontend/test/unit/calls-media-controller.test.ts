/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';

const apiMock = vi.hoisted(() => vi.fn());
const noiseSuppressionMock = vi.hoisted(() => vi.fn());
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: apiMock }));
vi.mock('@/utility/calls-noise-suppression.js', () => ({ createCallsNoiseSuppression: noiseSuppressionMock }));

import { CallsMediaController } from '@/utility/calls-media.js';

class FakePeerConnection extends EventTarget {
	public static instances: FakePeerConnection[] = [];
	public connectionState = 'connected';
	public iceGatheringState = 'complete';
	public localDescription: RTCSessionDescriptionInit | null = null;
	public transceivers: RTCRtpTransceiver[] = [];
	public signalingState = 'stable';
	public sender = {
		track: null as MediaStreamTrack | null,
		replaceTrack: vi.fn(async (track: MediaStreamTrack | null) => { this.sender.track = track; }),
	};
	public config: RTCConfiguration | undefined;
	constructor(config?: RTCConfiguration) { super(); this.config = config; FakePeerConnection.instances.push(this); }
	public addTransceiver(trackOrKind: MediaStreamTrack | string, init?: RTCRtpTransceiverInit) {
		const track = typeof trackOrKind === 'string' ? null : trackOrKind;
		const sender = this.transceivers.length === 0 ? this.sender : {
			track,
			replaceTrack: vi.fn(async (next: MediaStreamTrack | null) => { sender.track = next; }),
		};
		if (this.transceivers.length === 0) this.sender.track = track;
		const transceiver = {
			mid: String(this.transceivers.length),
			direction: init?.direction ?? 'sendrecv',
			sender,
			receiver: { track: { stop: vi.fn() } },
			setCodecPreferences: vi.fn(), stop: vi.fn(),
		} as unknown as RTCRtpTransceiver;
		this.transceivers.push(transceiver);
		return transceiver;
	}
	public getSenders() { return this.transceivers.map(transceiver => transceiver.sender); }
	public getTransceivers() { return this.transceivers; }
	public getConfiguration() { return {}; }
	public close() {}
	public async setRemoteDescription(description?: RTCSessionDescriptionInit) {
		if (description?.type === 'offer') this.signalingState = 'have-remote-offer';
		else if (description?.type === 'answer' || description?.type === 'rollback') this.signalingState = 'stable';
	}
	public async setLocalDescription(description: RTCSessionDescriptionInit) { this.localDescription = description; this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable'; }
	public async createOffer() { return { type: 'offer' as const, sdp: 'offer' }; }
	public async createAnswer() { return { type: 'answer' as const, sdp: 'answer' }; }
	public getStats(): Promise<Map<string, Record<string, unknown>>> {
		return Promise.resolve(new Map([
			['outbound', { type: 'outbound-rtp', kind: 'audio', packetsSent: 1, bytesSent: 1 }],
			['transport', { type: 'transport', dtlsState: 'connected' }],
		]));
	}
	public setConfiguration() {}
}

function installBrowserMedia(getUserMedia: ReturnType<typeof vi.fn>, getDisplayMedia = vi.fn()) {
	Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
	Object.defineProperty(navigator, 'mediaDevices', {
		configurable: true,
		value: { getUserMedia, getDisplayMedia, enumerateDevices: vi.fn().mockResolvedValue([]), addEventListener: vi.fn(), removeEventListener: vi.fn() },
	});
	vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
	vi.stubGlobal('RTCRtpReceiver', { getCapabilities: vi.fn().mockReturnValue({ codecs: [{ mimeType: 'audio/opus', clockRate: 48_000 }] }) });
	vi.stubGlobal('RTCRtpSender', { getCapabilities: vi.fn().mockReturnValue({ codecs: [
		{ mimeType: 'video/VP8', clockRate: 90_000 },
		{ mimeType: 'video/rtx', clockRate: 90_000 },
		{ mimeType: 'video/H264', clockRate: 90_000 },
	] }) });
}

describe('CallsMediaController', () => {
	beforeEach(() => {
		FakePeerConnection.instances = [];
		noiseSuppressionMock.mockReset();
		noiseSuppressionMock.mockImplementation(async (stream: MediaStream) => ({ track: stream.getAudioTracks()[0], setInputSensitivity: vi.fn(), setInputVolume: vi.fn(), setEnabled: vi.fn(), setMuted: vi.fn(), close: vi.fn() }));
		apiMock.mockReset();
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/turn-credentials') return null;
			if (endpoint === 'calls/media/credential/refresh') return { mediaCredential: 'speaker-credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/session/create') return { participantId: 'participant-a', generation: 1, canPublish: false, mediaCredential: 'credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: [] };
			if (endpoint === 'calls/media/tracks/publish') return { publicationId: `publication-${apiMock.mock.calls.length}`, negotiation: { requiresImmediateRenegotiation: false, sessionDescription: null, trackErrors: [] } };
			if (endpoint === 'calls/media/tracks/activate') return undefined;
			if (endpoint === 'calls/media/tracks/close') return { requiresImmediateRenegotiation: false, sessionDescription: null, trackErrors: [] };
			throw new Error(`unexpected endpoint: ${endpoint}`);
		});
	});

	function makeTrack(kind: 'audio' | 'video'): MediaStreamTrack {
		return Object.assign(new EventTarget(), { kind, enabled: true, readyState: 'live', stop: vi.fn(), applyConstraints: vi.fn().mockResolvedValue(undefined), contentHint: '', getSettings: () => ({ deviceId: 'microphone-a' }) }) as unknown as MediaStreamTrack;
	}

	function stream(track: MediaStreamTrack): MediaStream {
		return { getAudioTracks: () => track.kind === 'audio' ? [track] : [], getVideoTracks: () => track.kind === 'video' ? [track] : [], getTracks: () => [track] } as MediaStream;
	}

	test('subscribes to remote audio while the publisher transport is still connecting', async () => {
		installBrowserMedia(vi.fn().mockResolvedValue(stream(makeTrack('audio'))));
		const respond = apiMock.getMockImplementation()!;
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/tracks/publish') FakePeerConnection.instances[0].connectionState = 'connecting';
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: [{ id: 'remote-audio', participantId: 'participant-b', mediaKind: 'audio', mediaSource: 'microphone' }] };
			if (endpoint === 'calls/media/tracks/subscribe') return { subscriptions: [{ publicationId: 'remote-audio', mid: '1' }], requiresImmediateRenegotiation: false, sessionDescription: { type: 'offer', sdp: 'subscribe-offer' }, trackErrors: [] };
			if (endpoint === 'calls/media/renegotiate') return { requiresImmediateRenegotiation: false, sessionDescription: null, trackErrors: [] };
			return respond(endpoint);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		const connecting = controller.connect();
		try {
			await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith('calls/media/renegotiate', expect.anything()));
			expect(FakePeerConnection.instances[0].connectionState).toBe('connecting');
			expect(controller.state).toBe('negotiating');
		} finally {
			FakePeerConnection.instances[0].connectionState = 'connected';
			FakePeerConnection.instances[0].dispatchEvent(new Event('connectionstatechange'));
			await connecting;
			await controller.close();
		}
	});

	test('a listener announces readiness after subscription negotiation and transport connection', async () => {
		installBrowserMedia(vi.fn());
		const respond = apiMock.getMockImplementation()!;
		let finishNegotiation!: (value: unknown) => void;
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/reconcile') {
				FakePeerConnection.instances[0].connectionState = 'connecting';
				return { roomRevision: 1, publications: [{ id: 'remote-audio', participantId: 'participant-b', mediaKind: 'audio', mediaSource: 'microphone' }] };
			}
			if (endpoint === 'calls/media/tracks/subscribe') return { subscriptions: [{ publicationId: 'remote-audio', mid: '1' }], requiresImmediateRenegotiation: false, sessionDescription: { type: 'offer', sdp: 'subscribe-offer' } };
			if (endpoint === 'calls/media/renegotiate') return new Promise(resolve => { finishNegotiation = resolve; });
			return respond(endpoint);
		});
		const ready = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener', onReady: ready });
		const connecting = controller.connect();
		try {
			await vi.waitFor(() => expect(finishNegotiation).toBeDefined());
			expect(ready).not.toHaveBeenCalled();
			finishNegotiation({ requiresImmediateRenegotiation: false, sessionDescription: null });
			await new Promise(resolve => setTimeout(resolve, 0));
			expect(ready).not.toHaveBeenCalled();
			FakePeerConnection.instances[0].connectionState = 'connected';
			FakePeerConnection.instances[0].dispatchEvent(new Event('connectionstatechange'));
			await connecting;
			expect(ready).toHaveBeenCalledOnce();
		} finally {
			await controller.close();
		}
	});

	test('a muted host connects and listens without polling, then resumes speaking detection on unmute', async () => {
		vi.useFakeTimers();
		const getUserMedia = vi.fn().mockResolvedValue(stream(makeTrack('audio')));
		installBrowserMedia(getUserMedia);
		const stats = vi.spyOn(FakePeerConnection.prototype, 'getStats').mockResolvedValue(new Map());
		const onStats = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'host', onStats });
		await controller.setMuted(true);
		let connected = false;
		const connecting = controller.connect().then(() => { connected = true; });
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(connected).toBe(true);
			expect(getUserMedia).not.toHaveBeenCalled();
			expect(controller.localTrack).toBeNull();
			expect(stats).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(stats).not.toHaveBeenCalled();
			expect(onStats).not.toHaveBeenCalled();
			await controller.setMuted(false);
			expect(getUserMedia).toHaveBeenCalledOnce();
			expect(controller.localTrack).not.toBeNull();
			await vi.advanceTimersByTimeAsync(1000);
			expect(stats.mock.calls.length).toBeGreaterThan(0);
			const polled = stats.mock.calls.length;
			await controller.setMuted(true);
			await vi.advanceTimersByTimeAsync(1000);
			expect(stats).toHaveBeenCalledTimes(polled);
		} finally {
			const closing = controller.close();
			await vi.advanceTimersByTimeAsync(250);
			await Promise.allSettled([connecting, closing]);
			stats.mockRestore();
			vi.useRealTimers();
		}
	});

	test('a listener receives the connection without polling microphone statistics', async () => {
		vi.useFakeTimers();
		installBrowserMedia(vi.fn());
		const stats = vi.spyOn(FakePeerConnection.prototype, 'getStats');
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener', onStats: vi.fn() });
		try {
			await controller.connect();
			FakePeerConnection.instances[0].dispatchEvent(new Event('connectionstatechange'));
			await vi.advanceTimersByTimeAsync(60_000);
			expect(controller.state).toBe('connected');
			expect(stats).not.toHaveBeenCalled();
		} finally {
			await controller.close();
			stats.mockRestore();
			vi.useRealTimers();
		}
	});

	test('unmuted speech keeps 120 detection samples per minute and detects silence on the next sample', async () => {
		vi.useFakeTimers();
		installBrowserMedia(vi.fn().mockResolvedValue(stream(makeTrack('audio'))));
		let audioLevel = 0.1;
		const stats = vi.spyOn(FakePeerConnection.prototype, 'getStats').mockImplementation(async () => new Map([
			['source', { type: 'media-source', audioLevel }],
		]));
		const onStats = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onStats });
		try {
			await controller.connect();
			FakePeerConnection.instances[0].dispatchEvent(new Event('connectionstatechange'));
			await vi.advanceTimersByTimeAsync(499);
			expect(onStats).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(onStats).toHaveBeenLastCalledWith(expect.objectContaining({ audioLevel: 0.1 }), true);
			await vi.advanceTimersByTimeAsync(59_500);
			expect(stats).toHaveBeenCalledTimes(120);
			expect(onStats).toHaveBeenCalledTimes(120);
			expect(controller.localTrack?.enabled).toBe(true);
			audioLevel = 0;
			await vi.advanceTimersByTimeAsync(500);
			expect(onStats).toHaveBeenLastCalledWith(expect.objectContaining({ audioLevel: 0 }), false);
		} finally {
			await controller.close();
			stats.mockRestore();
			vi.useRealTimers();
		}
	});

	test('fails and releases the microphone when the transport never connects', async () => {
		vi.useFakeTimers();
		const microphone = makeTrack('audio');
		installBrowserMedia(vi.fn().mockResolvedValue(stream(microphone)));
		const respond = apiMock.getMockImplementation()!;
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/tracks/publish') FakePeerConnection.instances[0].connectionState = 'connecting';
			return respond(endpoint);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		const connecting = expect(controller.connect()).rejects.toThrow('Calls media connection timed out');
		try {
			await vi.advanceTimersByTimeAsync(10_000);
			await connecting;
			expect(controller.state).toBe('failed');
			expect(microphone.stop).toHaveBeenCalledOnce();
		} finally {
			await controller.close();
			vi.useRealTimers();
		}
	});

	test('publishes camera and screen separately and browser stop sharing preserves camera and microphone', async () => {
		const audio = makeTrack('audio');
		const camera = makeTrack('video');
		const screen = makeTrack('video');
		const getUserMedia = vi.fn().mockResolvedValueOnce(stream(audio)).mockResolvedValueOnce(stream(camera));
		const getDisplayMedia = vi.fn().mockResolvedValue(stream(screen));
		installBrowserMedia(getUserMedia, getDisplayMedia);
		const localTrack = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onLocalTrack: localTrack });
		await controller.connect();
		expect(getUserMedia).toHaveBeenCalledTimes(1);
		expect(getDisplayMedia).not.toHaveBeenCalled();
		await controller.startVideo('camera');
		await controller.startVideo('screen');
		for (const transceiver of FakePeerConnection.instances[0].transceivers.slice(1)) {
			expect(transceiver.setCodecPreferences).toHaveBeenCalledWith([
				{ mimeType: 'video/VP8', clockRate: 90_000 },
				{ mimeType: 'video/rtx', clockRate: 90_000 },
			]);
		}
		expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/publish', expect.objectContaining({ mediaSource: 'camera', mid: '1' }));
		expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/publish', expect.objectContaining({ mediaSource: 'screen', mid: '2' }));
		screen.dispatchEvent(new Event('ended'));
		await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/close', expect.anything()));
		expect(localTrack).toHaveBeenCalledWith('screen', null, expect.any(String));
		expect(camera.stop).not.toHaveBeenCalled();
		expect(audio.stop).not.toHaveBeenCalled();
		await controller.close();
		expect(camera.stop).toHaveBeenCalled();
		expect(audio.stop).toHaveBeenCalled();
	});

	test('mute disables microphone capture and suspends processing without interrupting video or the peer, and switching while muted acquires the new device on unmute', async () => {
		const audio = makeTrack('audio');
		const camera = makeTrack('video');
		const replacement = makeTrack('audio');
		const processing = { track: makeTrack('audio'), setInputSensitivity: vi.fn(), setInputVolume: vi.fn(), setEnabled: vi.fn(), setMuted: vi.fn(), close: vi.fn() };
		noiseSuppressionMock.mockResolvedValueOnce(processing);
		const getUserMedia = vi.fn().mockResolvedValueOnce(stream(audio)).mockResolvedValueOnce(stream(camera)).mockResolvedValueOnce(stream(replacement));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect('microphone-a');
		await controller.startVideo('camera');
		const peer = FakePeerConnection.instances[0];
		const publishingCount = apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish').length;

		await controller.setMuted(true);
		expect(audio.stop).toHaveBeenCalledOnce();
		expect(processing.close).toHaveBeenCalledOnce();
		expect(controller.localTrack).toBeNull();
		expect(peer.sender.replaceTrack).toHaveBeenCalled();

		// Switching microphone and settings while muted does not capture until unmute.
		await controller.switchMicrophone('microphone-b');
		await controller.setNoiseSuppression('none');
		expect(getUserMedia).toHaveBeenCalledTimes(2);
		expect(camera.stop).not.toHaveBeenCalled();
		await controller.setMuted(false);

		expect(controller.localTrack).toBe(replacement);
		const replacementProcessing = await noiseSuppressionMock.mock.results[1].value;
		expect(replacementProcessing.setEnabled).toHaveBeenLastCalledWith(false);
		expect(peer.sender.replaceTrack).toHaveBeenLastCalledWith(replacement);
		expect(replacement.enabled).toBe(true);
		expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({ audio: expect.objectContaining({ deviceId: { exact: 'microphone-b' }, noiseSuppression: false }) }));
		expect(FakePeerConnection.instances).toHaveLength(1);
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish')).toHaveLength(publishingCount);
		expect(camera.stop).not.toHaveBeenCalled();
		await controller.close();
	});

	test.each(['host', 'speaker'] as const)('%s joins and reconnects muted without requesting capture, then can unmute', async role => {
		const audio = makeTrack('audio');
		const getUserMedia = vi.fn().mockResolvedValue(stream(audio));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role });
		await controller.setMuted(true);
		await controller.connect('microphone-a');
		FakePeerConnection.instances[0].connectionState = 'failed';
		FakePeerConnection.instances[0].dispatchEvent(new Event('connectionstatechange'));
		await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(2));
		await controller.reconcile();
		expect(getUserMedia).not.toHaveBeenCalled();
		expect(apiMock).not.toHaveBeenCalledWith('calls/media/tracks/publish', expect.anything());
		await controller.setMuted(false);
		expect(getUserMedia).toHaveBeenCalledOnce();
		expect(controller.localTrack).toBe(audio);
		expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/publish', expect.anything());
		await controller.close();
	});

	test('unmute during peer reconnection stays muted until microphone capture can resume', async () => {
		const audio = makeTrack('audio');
		const getUserMedia = vi.fn().mockResolvedValue(stream(audio));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.setMuted(true);
		await controller.connect();
		let finishReconnect!: (value: unknown) => void;
		apiMock.mockImplementationOnce(() => new Promise(resolve => { finishReconnect = resolve; }));
		const peer = FakePeerConnection.instances[0];
		peer.connectionState = 'failed';
		peer.dispatchEvent(new Event('connectionstatechange'));
		await vi.waitFor(() => expect(finishReconnect).toBeTypeOf('function'));
		try {
			await expect(controller.setMuted(false)).rejects.toMatchObject({ name: 'NotFoundError' });
			expect(controller.localTrack).toBeNull();
			expect(getUserMedia).not.toHaveBeenCalled();
		} finally {
			finishReconnect({ participantId: 'participant-a', generation: 2, mediaCredential: 'credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() });
			await controller.reconcile();
		}
		await controller.switchMicrophone('microphone-b');
		expect(getUserMedia).not.toHaveBeenCalled();
		await controller.setMuted(false);
		expect(controller.localTrack).toBe(audio);
		await controller.close();
	});

	test('failed unmute after joining muted stays muted and can be retried', async () => {
		const replacement = makeTrack('audio');
		const getUserMedia = vi.fn().mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError')).mockResolvedValueOnce(stream(replacement));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.setMuted(true);
		await controller.connect();
		await expect(controller.setMuted(false)).rejects.toMatchObject({ name: 'NotAllowedError' });
		expect(controller.localTrack).toBeNull();
		await controller.switchMicrophone('microphone-b');
		expect(getUserMedia).toHaveBeenCalledTimes(1);
		await controller.setMuted(false);
		expect(controller.localTrack).toBe(replacement);
		await controller.close();
	});

	test('mute cancels pending unmute capture and stops a late permission grant', async () => {
		let grantCapture!: (value: MediaStream) => void;
		const audio = makeTrack('audio');
		const getUserMedia = vi.fn(() => new Promise<MediaStream>(resolve => { grantCapture = resolve; }));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.setMuted(true);
		await controller.connect();
		const unmuting = controller.setMuted(false);
		const rejected = expect(unmuting).rejects.toMatchObject({ name: 'AbortError' });
		await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
		await controller.setMuted(true);
		await rejected;
		grantCapture(stream(audio));
		await vi.waitFor(() => expect(audio.stop).toHaveBeenCalledOnce());
		expect(controller.localTrack).toBeNull();
		await controller.close();
	});

	test('publishes two screen shares with independent audio and stops only the selected share', async () => {
		const microphone = makeTrack('audio');
		const screens = [makeTrack('video'), makeTrack('video')];
		const audios = [makeTrack('audio'), makeTrack('audio')];
		const getDisplayMedia = vi.fn();
		for (let index = 0; index < screens.length; index++) {
			getDisplayMedia.mockResolvedValueOnce({ getVideoTracks: () => [screens[index]], getAudioTracks: () => [audios[index]], getTracks: () => [screens[index], audios[index]] });
		}
		installBrowserMedia(vi.fn().mockResolvedValue(stream(microphone)), getDisplayMedia);
		const localTrack = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onLocalTrack: localTrack });
		await controller.connect();
		await controller.startVideo('screen');
		await controller.startVideo('screen');
		expect(getDisplayMedia).toHaveBeenCalledTimes(2);
		expect(getDisplayMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: true }));
		const publications = apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish');
		expect(publications.slice(1).map(([, input]) => input.mid)).toEqual(['1', '2', '3', '4']);
		expect(publications[2][1].screenPublicationId).toBeDefined();
		expect(publications[4][1].screenPublicationId).toBeDefined();
		expect(publications[2][1].screenPublicationId).not.toBe(publications[4][1].screenPublicationId);
		await controller.setVideoQuality('screen', { height: 1080, frameRate: 60 });
		for (const screen of screens) expect(screen.applyConstraints).toHaveBeenCalledOnce();
		screens[0].dispatchEvent(new Event('ended'));
		await vi.waitFor(() => expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/close')).toHaveLength(2));
		expect(audios[0].stop).toHaveBeenCalledOnce();
		expect(screens[1].stop).not.toHaveBeenCalled();
		expect(audios[1].stop).not.toHaveBeenCalled();
		expect(microphone.stop).not.toHaveBeenCalled();
		audios[1].dispatchEvent(new Event('ended'));
		await vi.waitFor(() => expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/close')).toHaveLength(3));
		expect(screens[1].stop).not.toHaveBeenCalled();
		await controller.close();
		expect(audios[1].stop).toHaveBeenCalledOnce();
	});

	test.each(['camera', 'screen'] as const)('stops local %s capture when moderation removes its publication', async source => {
		const audio = makeTrack('audio');
		const camera = makeTrack('video');
		const screen = makeTrack('video');
		installBrowserMedia(vi.fn().mockResolvedValueOnce(stream(audio)).mockResolvedValueOnce(stream(camera)), vi.fn().mockResolvedValue(stream(screen)));
		const localTrack = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onLocalTrack: localTrack });
		await controller.connect();
		await controller.startVideo('camera');
		await controller.startVideo('screen');
		const publishCalls = apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish');
		const publications = publishCalls.map(([, input]) => ({ id: `publication-${apiMock.mock.calls.findIndex(call => call[1] === input) + 1}`, participantId: 'participant-a', mediaKind: 'video', mediaSource: input.mediaSource }));
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 2, publications: publications.filter(publication => publication.mediaSource !== source) };
			return {};
		});
		await controller.reconcile();
		expect((source === 'camera' ? camera : screen).stop).toHaveBeenCalledOnce();
		expect((source === 'camera' ? screen : camera).stop).not.toHaveBeenCalled();
		expect(audio.stop).not.toHaveBeenCalled();
		expect(localTrack).toHaveBeenCalledWith(source, null, expect.any(String));
		expect(apiMock).not.toHaveBeenCalledWith('calls/media/tracks/close', expect.anything());
		await controller.close();
	});

	test('rapid noise suppression toggles preserve the sender and recording track without recapturing', async () => {
		const tracks = Array.from({ length: 2 }, () => makeTrack('audio'));
		const output = makeTrack('audio');
		const processing = { track: output, setInputSensitivity: vi.fn(), setInputVolume: vi.fn(), setEnabled: vi.fn(), setMuted: vi.fn(), close: vi.fn() };
		noiseSuppressionMock.mockResolvedValueOnce(processing);
		const getUserMedia = vi.fn();
		for (const track of tracks) getUserMedia.mockResolvedValueOnce(stream(track));
		installBrowserMedia(getUserMedia);
		const microphoneTrack = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onMicrophoneTrack: microphoneTrack });
		await controller.connect();
		const sessionCalls = apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/session/create').length;
		const sender = FakePeerConnection.instances[0].sender;
		sender.replaceTrack.mockClear();
		await controller.setNoiseSuppression('none');
		await controller.setNoiseSuppression('rnnoise');
		await controller.setNoiseSuppression('none');
		await controller.setNoiseSuppression('webrtc');
		await controller.setAutoGainControl(false);
		expect(tracks[0].applyConstraints).toHaveBeenLastCalledWith({ noiseSuppression: true, autoGainControl: false });
		await controller.setNoiseSuppression('none');
		controller.setInputVolume(150);
		expect(processing.setInputVolume).toHaveBeenLastCalledWith(150);
		controller.setInputSensitivity(-45);
		expect(processing.setInputSensitivity).toHaveBeenLastCalledWith(-45);
		expect(processing.setEnabled.mock.calls.map(([enabled]) => enabled)).toEqual([true, false, true, false, false, false]);
		expect(getUserMedia).toHaveBeenCalledTimes(1);
		expect(sender.replaceTrack).not.toHaveBeenCalled();
		expect(sender.track).toBe(output);
		expect(tracks[0].stop).not.toHaveBeenCalled();
		expect(tracks[0].enabled).toBe(true);
		expect(output.enabled).toBe(true);
		expect(microphoneTrack).toHaveBeenCalledExactlyOnceWith(output);
		await controller.switchMicrophone('other-mic');
		expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({ audio: expect.objectContaining({ noiseSuppression: false, autoGainControl: false, echoCancellation: { ideal: true }, deviceId: { exact: 'other-mic' } }) }));
		const replacement = await noiseSuppressionMock.mock.results[1].value;
		expect(replacement.setEnabled).toHaveBeenLastCalledWith(false);
		expect(processing.close).toHaveBeenCalledOnce();
		expect(tracks[0].stop).toHaveBeenCalledOnce();
		await controller.setNoiseSuppression('rnnoise');
		expect(getUserMedia).toHaveBeenCalledTimes(2);
		expect(tracks[1].enabled).toBe(true);
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/session/create')).toHaveLength(sessionCalls);
		await controller.close();
		expect(replacement.close).toHaveBeenCalledOnce();
		expect(tracks[1].stop).toHaveBeenCalledOnce();
	});

	test('muting during RNNoise loading releases capture and never publishes it', async () => {
		const raw = makeTrack('audio');
		const processing = { track: makeTrack('audio'), setInputSensitivity: vi.fn(), setInputVolume: vi.fn(), setEnabled: vi.fn(), setMuted: vi.fn(), close: vi.fn() };
		let finishLoading!: (value: typeof processing) => void;
		noiseSuppressionMock.mockImplementationOnce(() => new Promise(resolve => { finishLoading = resolve; }));
		installBrowserMedia(vi.fn().mockResolvedValue(stream(raw)));
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		const connecting = controller.connect();
		await vi.waitFor(() => expect(finishLoading).toBeTypeOf('function'));
		await controller.setNoiseSuppression('none');
		controller.setMuted(true);
		finishLoading(processing);
		await connecting;
		expect(processing.close).toHaveBeenCalledOnce();
		expect(raw.stop).toHaveBeenCalledOnce();
		expect(controller.localTrack).toBeNull();
		expect(apiMock).not.toHaveBeenCalled();
		await controller.close();
	});

	test('leaving during RNNoise loading releases capture and never publishes it', async () => {
		const raw = makeTrack('audio');
		const processing = { track: makeTrack('audio'), setInputSensitivity: vi.fn(), setInputVolume: vi.fn(), setEnabled: vi.fn(), setMuted: vi.fn(), close: vi.fn() };
		let finishLoading!: (value: typeof processing) => void;
		noiseSuppressionMock.mockImplementationOnce(() => new Promise(resolve => { finishLoading = resolve; }));
		installBrowserMedia(vi.fn().mockResolvedValue(stream(raw)));
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		const connecting = controller.connect();
		await vi.waitFor(() => expect(finishLoading).toBeTypeOf('function'));
		await controller.close();
		expect(raw.stop).toHaveBeenCalledOnce();
		expect(noiseSuppressionMock.mock.calls[0][2].aborted).toBe(true);
		finishLoading(processing);
		await connecting;
		expect(processing.close).toHaveBeenCalledOnce();
		expect(controller.localTrack).toBeNull();
		expect(apiMock).not.toHaveBeenCalled();
	});

	test('RNNoise load failure keeps microphone audio available and reports suppression off', async () => {
		const raw = makeTrack('audio');
		const changed = vi.fn();
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		noiseSuppressionMock.mockRejectedValueOnce(new Error('WASM download failed'));
		installBrowserMedia(vi.fn().mockResolvedValue(stream(raw)));
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onNoiseSuppressionChanged: changed });
		await controller.connect();
		expect(FakePeerConnection.instances[0].sender.track).toBe(raw);
		expect(changed).toHaveBeenCalledWith('none');
		await expect(controller.setNoiseSuppression('rnnoise')).rejects.toThrow('RNNoise is unavailable');
		expect(raw.stop).not.toHaveBeenCalled();
		await controller.close();
		warning.mockRestore();
	});

	test('keeps configured input processing when RNNoise fails during initialization', async () => {
		const raw = makeTrack('audio');
		const processing = { track: makeTrack('audio'), setInputSensitivity: vi.fn(), setInputVolume: vi.fn(), setEnabled: vi.fn(), setMuted: vi.fn(), close: vi.fn() };
		noiseSuppressionMock.mockImplementationOnce(async (_stream, onError) => {
			onError(new Error('RNNoise download failed'));
			return processing;
		});
		installBrowserMedia(vi.fn().mockResolvedValue(stream(raw)));
		const changed = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onNoiseSuppressionChanged: changed });
		controller.setInputSensitivity(-45);
		controller.setInputVolume(50);
		await controller.connect();
		expect(changed).toHaveBeenCalledWith('none');
		expect(processing.setEnabled).toHaveBeenLastCalledWith(false);
		expect(processing.setInputSensitivity).toHaveBeenCalledWith(-45);
		expect(processing.setInputVolume).toHaveBeenCalledWith(50);
		expect(controller.localTrack).toBe(processing.track);
		await controller.close();
	});

	test('switching microphone while muted releases the old device and defers capture until unmute', async () => {
		const tracks = [makeTrack('audio'), makeTrack('audio')];
		const processors = tracks.map(() => ({ track: makeTrack('audio'), setInputSensitivity: vi.fn(), setInputVolume: vi.fn(), setEnabled: vi.fn(), setMuted: vi.fn(), close: vi.fn() }));
		noiseSuppressionMock.mockResolvedValueOnce(processors[0]).mockResolvedValueOnce(processors[1]);
		installBrowserMedia(vi.fn().mockResolvedValueOnce(stream(tracks[0])).mockResolvedValueOnce(stream(tracks[1])));
		const microphoneTrack = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onMicrophoneTrack: microphoneTrack });
		await controller.connect();
		await controller.setMuted(true);
		expect(tracks[0].stop).toHaveBeenCalledOnce();
		expect(processors[0].close).toHaveBeenCalledOnce();
		expect(controller.localTrack).toBeNull();
		await controller.switchMicrophone('other-mic');
		expect(tracks[1].stop).not.toHaveBeenCalled();
		expect(processors[1].close).not.toHaveBeenCalled();
		expect(microphoneTrack).toHaveBeenLastCalledWith(null);
		await controller.close();
	});

	test('failed microphone replacement after mute releases both microphones without restoring capture', async () => {
		const tracks = [makeTrack('audio'), makeTrack('audio')];
		const processors = tracks.map(() => ({ track: makeTrack('audio'), setInputSensitivity: vi.fn(), setInputVolume: vi.fn(), setEnabled: vi.fn(), setMuted: vi.fn(), close: vi.fn() }));
		noiseSuppressionMock.mockResolvedValueOnce(processors[0]).mockResolvedValueOnce(processors[1]);
		installBrowserMedia(vi.fn().mockResolvedValueOnce(stream(tracks[0])).mockResolvedValueOnce(stream(tracks[1])));
		const microphoneTrack = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onMicrophoneTrack: microphoneTrack });
		await controller.connect();
		const sender = FakePeerConnection.instances[0].sender;
		sender.replaceTrack.mockClear();
		let failReplacement!: (error: Error) => void;
		sender.replaceTrack.mockImplementationOnce(() => new Promise((_resolve, reject) => { failReplacement = reject; }));
		const switching = controller.switchMicrophone('other-mic');
		const rejected = expect(switching).rejects.toThrow('Replacement failed');
		await vi.waitFor(() => expect(failReplacement).toBeTypeOf('function'));
		const muting = controller.setMuted(true);
		failReplacement(new Error('Replacement failed'));
		await rejected;
		await muting;
		for (const track of tracks) expect(track.stop).toHaveBeenCalled();
		for (const processor of processors) expect(processor.close).toHaveBeenCalled();
		expect(controller.localTrack).toBeNull();
		expect(sender.track).toBeNull();
		expect(sender.replaceTrack).not.toHaveBeenCalledWith(processors[0].track);
		expect(microphoneTrack).toHaveBeenLastCalledWith(null);
		await controller.close();
	});

	test.each(['camera', 'screen'] as const)('changes %s quality on the existing track without republishing', async source => {
		const audio = makeTrack('audio');
		const video = makeTrack('video');
		const getUserMedia = vi.fn().mockResolvedValueOnce(stream(audio)).mockResolvedValue(stream(video));
		const getDisplayMedia = vi.fn().mockResolvedValue(stream(video));
		installBrowserMedia(getUserMedia, getDisplayMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		await controller.startVideo(source, undefined, { height: 1080, frameRate: 60 });
		const capture = source === 'camera' ? getUserMedia : getDisplayMedia;
		expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ video: expect.objectContaining({
			width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 60, max: 60 },
		}) }));
		const publicationCount = apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish').length;
		await controller.setVideoQuality(source, { height: 480, frameRate: 15 });
		expect(video.applyConstraints).toHaveBeenCalledWith({ width: { ideal: 854, max: 854 }, height: { ideal: 480, max: 480 }, frameRate: { ideal: 15, max: 15 } });
		await controller.setVideoQuality(source, { height: 2160, frameRate: 144 });
		expect(video.applyConstraints).toHaveBeenLastCalledWith({ width: { ideal: 3840, max: 3840 }, height: { ideal: 2160, max: 2160 }, frameRate: { ideal: 144, max: 144 } });
		await controller.setVideoQuality(source, { height: 'source', frameRate: 144 });
		expect(video.applyConstraints).toHaveBeenLastCalledWith({ frameRate: { ideal: 144, max: 144 } });
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish')).toHaveLength(publicationCount);
		expect(capture).toHaveBeenCalledTimes(source === 'camera' ? 2 : 1);
		expect(video.stop).not.toHaveBeenCalled();
		await controller.close();
	});

	test('publishes the previewed camera stream without capturing a second camera stream', async () => {
		const audio = makeTrack('audio');
		const camera = makeTrack('video');
		const getUserMedia = vi.fn().mockResolvedValue(stream(audio));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		await controller.startVideo('camera', undefined, { height: 720, frameRate: 30 }, stream(camera));
		expect(getUserMedia).toHaveBeenCalledTimes(1);
		expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/publish', expect.objectContaining({ mediaSource: 'camera' }));
		expect(camera.stop).not.toHaveBeenCalled();
		await controller.close();
	});

	test('switches the active camera without republishing or interrupting microphone audio', async () => {
		const audio = makeTrack('audio');
		const camera = makeTrack('video');
		const replacement = makeTrack('video');
		const localTrack = vi.fn();
		const getUserMedia = vi.fn().mockResolvedValueOnce(stream(audio)).mockResolvedValueOnce(stream(camera)).mockResolvedValueOnce(stream(replacement));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onLocalTrack: localTrack });
		await controller.connect();
		await controller.startVideo('camera');
		await controller.switchCamera('camera-b');
		expect(FakePeerConnection.instances[0].transceivers[1].sender.track).toBe(replacement);
		expect(camera.stop).toHaveBeenCalled();
		expect(audio.stop).not.toHaveBeenCalled();
		expect(localTrack).toHaveBeenLastCalledWith('camera', replacement, 'camera');
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish')).toHaveLength(2);
		expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({ video: expect.objectContaining({ deviceId: { exact: 'camera-b' } }), audio: false }));
		await controller.close();
		expect(replacement.stop).toHaveBeenCalled();
	});

	test('stops capture granted after leaving without publishing it', async () => {
		const audio = makeTrack('audio');
		const camera = makeTrack('video');
		let grantCapture!: (value: MediaStream) => void;
		installBrowserMedia(vi.fn().mockResolvedValueOnce(stream(audio)).mockImplementationOnce(() => new Promise(resolve => { grantCapture = resolve; })));
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		const starting = controller.startVideo('camera');
		await controller.close();
		grantCapture(stream(camera));
		await starting;
		expect(camera.stop).toHaveBeenCalled();
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish')).toHaveLength(1);
	});

	test.each(['local description', 'publication'] as const)('video %s failure stops capture and leaves microphone usable', async stage => {
		const audio = makeTrack('audio');
		const camera = makeTrack('video');
		installBrowserMedia(vi.fn().mockResolvedValueOnce(stream(audio)).mockResolvedValueOnce(stream(camera)));
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		const description = stage === 'local description' ? vi.spyOn(FakePeerConnection.prototype, 'setLocalDescription').mockRejectedValueOnce(new Error('video unavailable')) : null;
		if (stage === 'publication') apiMock.mockRejectedValueOnce(new Error('video unavailable'));
		await expect(controller.startVideo('camera')).rejects.toThrow('video unavailable');
		expect(camera.stop).toHaveBeenCalled();
		expect(audio.stop).not.toHaveBeenCalled();
		expect(FakePeerConnection.instances[0]?.signalingState).toBe('stable');
		expect(FakePeerConnection.instances[0].transceivers[1].stop).toHaveBeenCalledOnce();
		description?.mockRestore();
		await controller.close();
	});

	test('routes remote video through the negotiated mid and removes a closed publication', async () => {
		installBrowserMedia(vi.fn());
		const remote = makeTrack('video');
		const publication = { id: 'screen-id', participantId: 'participant-b', mediaKind: 'video', mediaSource: 'screen' };
		let available = true;
		const fallback = apiMock.getMockImplementation()!;
		apiMock.mockImplementation(async (endpoint, input) => {
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: available ? [publication] : [] };
			if (endpoint === 'calls/media/tracks/subscribe') return { subscriptions: [{ publicationId: 'screen-id', mid: '7' }], sessionDescription: { type: 'answer', sdp: 'answer' }, requiresImmediateRenegotiation: false, trackErrors: [] };
			return fallback(endpoint, input);
		});
		const description = vi.spyOn(FakePeerConnection.prototype, 'setRemoteDescription').mockImplementation(async function (this: FakePeerConnection) {
			this.dispatchEvent(Object.assign(new Event('track'), { track: remote, transceiver: { mid: '7' } }));
		});
		const onRemoteTrack = vi.fn();
		const remoteRemoved = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener', onRemoteTrack, onRemoteRemoved: remoteRemoved });
		await controller.connect();
		expect(onRemoteTrack).toHaveBeenCalledWith(remote, publication);
		available = false;
		await controller.reconcile();
		expect(remoteRemoved).toHaveBeenCalledWith('screen-id');
		await controller.close();
		description.mockRestore();
	});

	test('a host receives a late speaker on the receiver already created while publishing', async () => {
		const microphone = makeTrack('audio');
		const remote = makeTrack('audio');
		installBrowserMedia(vi.fn().mockResolvedValue(stream(microphone)));
		const publication = { id: 'speaker-audio', participantId: 'participant-b', mediaKind: 'audio', mediaSource: 'microphone' };
		let available = false;
		const fallback = apiMock.getMockImplementation()!;
		apiMock.mockImplementation(async (endpoint, input) => {
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: available ? [publication] : [] };
			if (endpoint === 'calls/media/tracks/publish') return { publicationId: 'host-audio', negotiation: { requiresImmediateRenegotiation: false, sessionDescription: { type: 'answer', sdp: 'publish-answer' }, trackErrors: [] } };
			if (endpoint === 'calls/media/tracks/subscribe') return { subscriptions: [{ publicationId: publication.id, mid: '0' }], sessionDescription: { type: 'offer', sdp: 'subscribe-offer' }, requiresImmediateRenegotiation: true, trackErrors: [] };
			if (endpoint === 'calls/media/renegotiate') return { requiresImmediateRenegotiation: false, sessionDescription: null, trackErrors: [] };
			return fallback(endpoint, input);
		});
		const description = vi.spyOn(FakePeerConnection.prototype, 'setRemoteDescription').mockImplementation(async function (this: FakePeerConnection, input?: RTCSessionDescriptionInit) {
			if (input?.sdp !== 'publish-answer') return;
			const transceiver = this.transceivers[0];
			Object.assign(transceiver.receiver, { track: remote });
			this.dispatchEvent(Object.assign(new Event('track'), { track: remote, transceiver }));
		});
		const onRemoteTrack = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'host', onRemoteTrack });
		await controller.connect();
		expect(onRemoteTrack).not.toHaveBeenCalled();
		available = true;
		await controller.reconcile();
		expect(onRemoteTrack).toHaveBeenCalledWith(remote, publication);
		await controller.reconcile();
		expect(onRemoteTrack).toHaveBeenCalledTimes(1);
		await controller.close();
		description.mockRestore();
	});

	test('keeps a receiver reusable when a speaker leaves and another joins on the same mid', async () => {
		installBrowserMedia(vi.fn());
		const remote = makeTrack('audio');
		vi.mocked(remote.stop).mockImplementation(() => { Object.assign(remote, { readyState: 'ended' }); });
		const first = { id: 'first', participantId: 'participant-b', mediaKind: 'audio', mediaSource: 'microphone' };
		const second = { ...first, id: 'second', participantId: 'participant-c' };
		let publications = [first];
		const fallback = apiMock.getMockImplementation()!;
		apiMock.mockImplementation(async (endpoint, input) => {
			if (endpoint === 'calls/media/reconcile') return { publications };
			if (endpoint === 'calls/media/tracks/subscribe') return { subscriptions: [{ publicationId: publications[0].id, mid: '0' }], sessionDescription: { type: 'offer', sdp: 'subscribe-offer' }, requiresImmediateRenegotiation: true };
			if (endpoint === 'calls/media/renegotiate') return { sessionDescription: null, requiresImmediateRenegotiation: false };
			return fallback(endpoint, input);
		});
		const setRemote = vi.spyOn(FakePeerConnection.prototype, 'setRemoteDescription').mockImplementation(async function (this: FakePeerConnection, desc?: RTCSessionDescriptionInit) {
			if (desc?.type === 'offer' && this.transceivers.length === 0) {
				const transceiver = { mid: '0', direction: 'recvonly', sender: { track: null, replaceTrack: vi.fn() }, receiver: { track: remote }, setCodecPreferences: vi.fn(), stop: vi.fn() } as unknown as RTCRtpTransceiver;
				this.transceivers.push(transceiver);
				this.dispatchEvent(Object.assign(new Event('track'), { track: remote, transceiver }));
			}
		});
		const received = vi.fn();
		const removed = vi.fn();
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener', onRemoteTrack: received, onRemoteRemoved: removed });
		try {
			await controller.connect();
			expect(received).toHaveBeenLastCalledWith(remote, first);
			publications = [];
			await controller.reconcile();
			expect(removed).toHaveBeenCalledWith('first');
			expect(remote.stop).not.toHaveBeenCalled();
			publications = [second];
			await controller.reconcile();
			expect(remote.readyState).toBe('live');
			expect(received).toHaveBeenLastCalledWith(remote, second);
		} finally {
			await controller.close();
			setRemote.mockRestore();
		}
	});

	test('configures max-bundle and publishes a dedicated sendonly microphone transceiver without colliding with an existing remote mid 0', async () => {
		const remote = makeTrack('audio');
		const microphone = makeTrack('audio');
		installBrowserMedia(vi.fn().mockResolvedValue(stream(microphone)));
		const fallback = apiMock.getMockImplementation()!;
		apiMock.mockImplementation(async (endpoint, input) => {
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: [{ id: 'remote-a', participantId: 'participant-b', mediaKind: 'audio', mediaSource: 'microphone' }] };
			if (endpoint === 'calls/media/tracks/subscribe') return { subscriptions: [{ publicationId: 'remote-a', mid: '0' }], sessionDescription: { type: 'offer', sdp: 'subscribe-offer' }, requiresImmediateRenegotiation: true };
			if (endpoint === 'calls/media/renegotiate') return { sessionDescription: null, requiresImmediateRenegotiation: false };
			return fallback(endpoint, input);
		});
		const setRemote = vi.spyOn(FakePeerConnection.prototype, 'setRemoteDescription').mockImplementation(async function (this: FakePeerConnection, desc?: RTCSessionDescriptionInit) {
			if (desc?.type === 'offer' && this.transceivers.length === 0) {
				const transceiver = { mid: '0', direction: 'recvonly', sender: { track: null, replaceTrack: vi.fn() }, receiver: { track: remote }, setCodecPreferences: vi.fn(), stop: vi.fn() } as unknown as RTCRtpTransceiver;
				this.transceivers.push(transceiver);
				this.dispatchEvent(Object.assign(new Event('track'), { track: remote, transceiver }));
			}
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		try {
			await controller.setMuted(true);
			await controller.connect();
			const peer = FakePeerConnection.instances[0];
			expect(peer.config?.bundlePolicy).toBe('max-bundle');
			expect(peer.transceivers).toHaveLength(1);
			expect(peer.transceivers[0].mid).toBe('0');
			expect(peer.transceivers[0].direction).toBe('recvonly');

			await controller.setMuted(false);
			expect(peer.transceivers).toHaveLength(2);
			expect(peer.transceivers[0].direction).toBe('recvonly');
			expect(peer.transceivers[1].direction).toBe('sendonly');
			expect(peer.transceivers[1].mid).toBe('1');
			expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/publish', expect.objectContaining({ mid: '1' }));
		} finally {
			await controller.close();
			setRemote.mockRestore();
		}
	});

	test('rolls back local offer when microphone publication fails and does not call createAnswer on an answer negotiation', async () => {
		const microphone = makeTrack('audio');
		installBrowserMedia(vi.fn().mockResolvedValue(stream(microphone)));
		const fallback = apiMock.getMockImplementation()!;
		let attempts = 0;
		apiMock.mockImplementation(async (endpoint, input) => {
			if (endpoint === 'calls/media/tracks/publish') {
				if (++attempts === 1) throw new Error('publish failed');
				return { publicationId: 'pub-mic', negotiation: { sessionDescription: { type: 'answer', sdp: 'answer-sdp' }, requiresImmediateRenegotiation: true, trackErrors: [] } };
			}
			return fallback(endpoint, input);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		try {
			await controller.setMuted(true);
			await controller.connect();
			const peer = FakePeerConnection.instances[0];
			const createAnswer = vi.spyOn(peer, 'createAnswer');
			await expect(controller.setMuted(false)).rejects.toThrow('publish failed');
			expect(peer.signalingState).toBe('stable');

			await controller.setMuted(false);
			expect(peer.signalingState).toBe('stable');
			expect(createAnswer).not.toHaveBeenCalled();
		} finally {
			await controller.close();
		}
	});

	test('listener connects without requesting microphone permission', async () => {
		const getUserMedia = vi.fn();
		installBrowserMedia(getUserMedia);
		const states: string[] = [];
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener', onState: state => states.push(state) });

		await controller.connect();

		expect(getUserMedia).not.toHaveBeenCalled();
		expect(apiMock).toHaveBeenCalledWith('calls/media/session/create', expect.objectContaining({ roomId: 'room-a' }));
		expect(states).toContain('creating-session');
		expect(controller.state).toBe('connected');
	});

	test('recovery identifies the connection generation it is replacing', async () => {
		installBrowserMedia(vi.fn());
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener', previousConnection: { connectionId: 'existing-device', generation: 7 } });
		await controller.connect();
		expect(apiMock).toHaveBeenCalledWith('calls/media/session/create', expect.objectContaining({ connectionId: 'existing-device', expectedGeneration: 7, replaceExisting: false }));
		await controller.close();
	});

	test('an unconfirmed handoff does not rotate the existing device TURN credentials', async () => {
		installBrowserMedia(vi.fn());
		apiMock.mockRejectedValue({ code: 'CALLS_CONNECTION_EXISTS' });
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener' });
		await expect(controller.connect()).rejects.toMatchObject({ code: 'CALLS_CONNECTION_EXISTS' });
		expect(apiMock).not.toHaveBeenCalledWith('calls/media/turn-credentials', expect.anything());
		expect(FakePeerConnection.instances).toHaveLength(0);
	});

	test('does not subscribe to the same remote publication twice', async () => {
		installBrowserMedia(vi.fn());
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/turn-credentials') return null;
			if (endpoint === 'calls/media/credential/refresh') return { mediaCredential: 'speaker-credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/session/create') return { participantId: 'participant-a', generation: 1, canPublish: false, mediaCredential: 'credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: [{ id: 'publication-b', participantId: 'participant-b' }] };
			if (endpoint === 'calls/media/tracks/subscribe') return { subscriptions: [{ publicationId: 'publication-b', mid: '1' }], requiresImmediateRenegotiation: false, sessionDescription: null, trackErrors: [] };
			throw new Error(`unexpected endpoint: ${endpoint}`);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener' });

		await controller.connect();
		await controller.reconcile();

		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/subscribe')).toHaveLength(1);
	});

	test('subscribes to more than 64 remote publications in sequential API batches', async () => {
		installBrowserMedia(vi.fn());
		const publications = Array.from({ length: 65 }, (_, index) => ({ id: `publication-${index}`, participantId: `speaker-${index}`, mediaKind: 'audio', mediaSource: 'microphone' }));
		const fallback = apiMock.getMockImplementation()!;
		const operations: string[] = [];
		apiMock.mockImplementation(async (endpoint, input) => {
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications };
			if (endpoint === 'calls/media/tracks/subscribe') {
				expect(input.publicationIds.length).toBeLessThanOrEqual(64);
				operations.push('subscribe');
				return { subscriptions: input.publicationIds.map((id: string) => ({ publicationId: id, mid: id })), sessionDescription: { type: 'offer', sdp: 'subscribe-offer' }, requiresImmediateRenegotiation: true, trackErrors: [] };
			}
			if (endpoint === 'calls/media/renegotiate') {
				operations.push('renegotiate');
				return { sessionDescription: null, requiresImmediateRenegotiation: false, trackErrors: [] };
			}
			return fallback(endpoint, input);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener' });
		await controller.connect();
		await controller.reconcile();
		const batches = apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/subscribe').map(([, input]) => input.publicationIds);
		expect(batches.map(batch => batch.length)).toEqual([64, 1]);
		expect(batches.flat()).toEqual(publications.map(publication => publication.id));
		expect(operations).toEqual(['subscribe', 'renegotiate', 'subscribe', 'renegotiate']);
		await controller.close();
	});

	test('recovers after a network switch interrupts the first reconnection without recapturing the microphone', async () => {
		const microphone = makeTrack('audio');
		const getUserMedia = vi.fn().mockResolvedValue(stream(microphone));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		const identity = controller.connectionIdentity;
		const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		try {
			apiMock.mockRejectedValueOnce(new TypeError('Network unavailable'));
			const peer = FakePeerConnection.instances[0]!;
			peer.connectionState = 'failed';
			peer.dispatchEvent(new Event('connectionstatechange'));
			await controller.reconcile();
			expect(controller.state).toBe('failed');

			await controller.reconcile();
			expect(FakePeerConnection.instances).toHaveLength(2);
			expect(apiMock).toHaveBeenCalledWith('calls/media/reconcile', { roomId: 'room-a' });
			expect(apiMock).toHaveBeenLastCalledWith('calls/media/tracks/activate', expect.objectContaining({ roomId: 'room-a' }));
			expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/session/create')).toHaveLength(3);
			expect(apiMock).toHaveBeenCalledWith('calls/media/session/create', expect.objectContaining({ connectionId: identity!.connectionId, expectedGeneration: identity!.generation }));
			expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish')).toHaveLength(2);
			expect(getUserMedia).toHaveBeenCalledOnce();
			expect(microphone.stop).not.toHaveBeenCalled();
			const recovered = FakePeerConnection.instances[1]!;
			recovered.dispatchEvent(new Event('connectionstatechange'));
			expect(controller.state).toBe('connected');
		} finally {
			await controller.close();
			log.mockRestore();
		}
		const sessionCreates = apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/session/create').length;
		await controller.reconcile();
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/session/create')).toHaveLength(sessionCreates);
	});

	test.each(['failed', 'disconnected'])('recovers a listener when a replacement peer becomes %s', async state => {
		installBrowserMedia(vi.fn());
		const respond = apiMock.getMockImplementation()!;
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: [{ id: 'publication-b', participantId: 'participant-b' }] };
			if (endpoint === 'calls/media/tracks/subscribe') return { subscriptions: [{ publicationId: 'publication-b', mid: '1' }], requiresImmediateRenegotiation: false, sessionDescription: null, trackErrors: [] };
			return respond(endpoint);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener' });
		try {
			await controller.connect();
			const peer = FakePeerConnection.instances[0]!;
			peer.dispatchEvent(new Event('connectionstatechange'));
			peer.connectionState = 'failed';
			peer.dispatchEvent(new Event('connectionstatechange'));
			await controller.reconcile();
			expect(controller.state).toBe('connected');

			const replacement = FakePeerConnection.instances[1]!;
			replacement.connectionState = state;
			replacement.dispatchEvent(new Event('connectionstatechange'));
			await controller.reconcile();
			expect(FakePeerConnection.instances).toHaveLength(3);
			expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/subscribe')).toHaveLength(3);
			FakePeerConnection.instances[2]!.dispatchEvent(new Event('connectionstatechange'));
			expect(controller.state).toBe('connected');
		} finally {
			await controller.close();
		}
	});

	test('serializes concurrent connection operations and reports state transitions', async () => {
		installBrowserMedia(vi.fn());
		let activeSessionCreates = 0;
		let maxActiveSessionCreates = 0;
		let releaseFirst!: () => void;
		const firstPending = new Promise<void>(resolve => { releaseFirst = resolve; });
		let sessionCreates = 0;
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/turn-credentials') return null;
			if (endpoint === 'calls/media/credential/refresh') return { mediaCredential: 'speaker-credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/session/create') {
				sessionCreates++;
				activeSessionCreates++;
				maxActiveSessionCreates = Math.max(maxActiveSessionCreates, activeSessionCreates);
				if (sessionCreates === 1) await firstPending;
				activeSessionCreates--;
				return { participantId: 'participant-a', generation: sessionCreates, canPublish: false, mediaCredential: 'credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			}
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: [] };
			throw new Error(`unexpected endpoint: ${endpoint}`);
		});
		const states: string[] = [];
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener', onState: state => states.push(state) });
		const first = controller.connect();
		const second = controller.connect();
		await vi.waitFor(() => expect(sessionCreates).toBe(1));
		releaseFirst();
		await Promise.all([first, second]);

		expect(sessionCreates).toBe(2);
		expect(maxActiveSessionCreates).toBe(1);
		expect(states).toEqual(expect.arrayContaining(['creating-session', 'reconnecting']));
	});

	test('speaking permission disables microphone capture without disabling camera publication', async () => {
		const getUserMedia = vi.fn().mockResolvedValue(stream(makeTrack('video')));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', canUseMicrophone: false });
		await controller.connect();
		await controller.switchMicrophone();
		expect(getUserMedia).not.toHaveBeenCalled();
		await controller.startVideo('camera');
		expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: false }));
		expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/publish', expect.objectContaining({ mediaSource: 'camera' }));
		await controller.close();
	});

	test.each([
		['host', 'NotFoundError'],
		['speaker', 'NotReadableError'],
		['host', 'NotAllowedError'],
	] as const)('%s joins without a microphone when capture fails with %s, then can enable it', async (role, errorName) => {
		const microphone = makeTrack('audio');
		installBrowserMedia(vi.fn().mockRejectedValueOnce(new DOMException('Microphone unavailable', errorName)).mockResolvedValue(stream(microphone)));
		const controller = new CallsMediaController({ roomId: 'room-a', role });

		await expect(controller.connect()).resolves.toBeUndefined();
		expect(controller.state).toBe('connected');
		expect(controller.localTrack).toBeNull();
		expect(apiMock).not.toHaveBeenCalledWith('calls/media/tracks/publish', expect.anything());
		await controller.switchMicrophone();
		expect(controller.localTrack).toBe(microphone);
		expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/publish', expect.objectContaining({ roomId: 'room-a' }));
		await controller.close();
	});

	test('promotes a listener muted and publishes on the existing connection when enabling the microphone', async () => {
		const microphone = makeTrack('audio');
		const capture = vi.fn().mockResolvedValue(stream(microphone));
		installBrowserMedia(capture);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener' });
		await controller.connect();
		const identity = controller.connectionIdentity;
		await controller.setMuted(true);
		controller.setRole('speaker');
		await controller.switchMicrophone();
		// A muted speaker does not hold microphone capture until it unmutes.
		expect(capture).not.toHaveBeenCalled();
		expect(apiMock).not.toHaveBeenCalledWith('calls/media/tracks/publish', expect.anything());
		await controller.setMuted(false);
		expect(capture).toHaveBeenCalledOnce();
		expect(controller.localTrack).toBe(microphone);
		expect(microphone.enabled).toBe(true);
		expect(FakePeerConnection.instances).toHaveLength(1);
		expect(controller.connectionIdentity).toEqual(identity);
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/session/create')).toHaveLength(1);
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish')).toHaveLength(1);
		expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/publish', expect.objectContaining({ mediaCredential: 'speaker-credential' }));
		await controller.close();
	});

	test('a promoted speaker publishes again after the first microphone publication fails', async () => {
		installBrowserMedia(vi.fn().mockImplementation(async () => stream(makeTrack('audio'))));
		const respond = apiMock.getMockImplementation()!;
		let publishAttempts = 0;
		apiMock.mockImplementation(async (endpoint: string, ...args: unknown[]) => {
			if (endpoint === 'calls/media/tracks/publish' && ++publishAttempts === 1) throw new Error('publish failed');
			return respond(endpoint, ...args);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener' });
		await controller.connect();
		controller.setRole('speaker');
		await expect(controller.switchMicrophone()).rejects.toThrow('publish failed');
		expect(controller.localTrack).toBeNull();
		await controller.switchMicrophone();
		expect(publishAttempts).toBe(2);
		expect(controller.localTrack).not.toBeNull();
		expect(FakePeerConnection.instances).toHaveLength(1);
		await controller.close();
	});

	test('a host joins when the browser provides no capture API', async () => {
		installBrowserMedia(vi.fn());
		Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'host' });
		await controller.connect();
		expect(controller.state).toBe('connected');
		expect(controller.localTrack).toBeNull();
		expect(apiMock).toHaveBeenCalledWith('calls/media/session/create', expect.objectContaining({ roomId: 'room-a' }));
		await controller.close();
	});

	test('retries the default microphone when a saved device is unavailable', async () => {
		const microphone = makeTrack('audio');
		const error = Object.assign(new DOMException('Saved device is missing', 'OverconstrainedError'), { constraint: 'deviceId' });
		const getUserMedia = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(stream(microphone));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'host' });
		await controller.connect('missing-microphone');
		expect(getUserMedia).toHaveBeenCalledTimes(2);
		expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({ audio: expect.not.objectContaining({ deviceId: expect.anything() }) }));
		expect(controller.localTrack).toBe(microphone);
		await controller.close();
	});

	test('does not retry a missing device after capture was cancelled', async () => {
		let failCapture!: (error: DOMException) => void;
		const getUserMedia = vi.fn(() => new Promise<MediaStream>((_resolve, reject) => { failCapture = reject; }));
		installBrowserMedia(getUserMedia);
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'host' });
		const connecting = controller.connect('missing-microphone');
		controller.cancelMicrophoneRequest();
		await connecting;
		failCapture(Object.assign(new DOMException('Missing device', 'OverconstrainedError'), { constraint: 'deviceId' }));
		await new Promise(resolve => window.setTimeout(resolve, 0));
		expect(getUserMedia).toHaveBeenCalledOnce();
		await controller.close();
	});

	test('a cancelled capture cannot consume the next microphone request', async () => {
		const oldTrack = makeTrack('audio');
		const newTrack = makeTrack('audio');
		let finishOld!: (value: MediaStream) => void;
		let finishNew!: (value: MediaStream) => void;
		installBrowserMedia(vi.fn()
			.mockImplementationOnce(() => new Promise<MediaStream>(resolve => { finishOld = resolve; }))
			.mockImplementationOnce(() => new Promise<MediaStream>(resolve => { finishNew = resolve; })));
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'host' });
		const first = controller.connect();
		controller.cancelMicrophoneRequest();
		await first;
		const second = controller.connect();
		finishOld(stream(oldTrack));
		await vi.waitFor(() => expect(oldTrack.stop).toHaveBeenCalledOnce());
		finishNew(stream(newTrack));
		await second;
		expect(controller.localTrack).toBe(newTrack);
		expect(newTrack.stop).not.toHaveBeenCalled();
		await controller.close();
	});

	test('cancels a pending microphone request without creating a provider session', async () => {
		installBrowserMedia(vi.fn(() => new Promise<MediaStream>(() => {})));
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		const connecting = controller.connect();
		await Promise.resolve();
		controller.cancelMicrophoneRequest();

		await expect(connecting).resolves.toBeUndefined();
		expect(controller.state).toBe('idle');
		expect(apiMock).not.toHaveBeenCalledWith('calls/media/session/create', expect.anything());
	});

	test('closing during a session request prevents queued recovery from reconnecting', async () => {
		installBrowserMedia(vi.fn());
		let resolveSession!: (value: unknown) => void;
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/turn-credentials') return null;
			if (endpoint === 'calls/media/credential/refresh') return { mediaCredential: 'speaker-credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/session/create') return new Promise(resolve => { resolveSession = resolve; });
			throw new Error(`unexpected endpoint: ${endpoint}`);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener' });
		const connecting = controller.connect();
		const queued = controller.connect();
		await vi.waitFor(() => expect(resolveSession).toBeTypeOf('function'));
		const closing = controller.close();
		expect(controller.state).toBe('leaving');
		resolveSession({ participantId: 'participant-a', generation: 1 });
		await Promise.all([connecting, queued, closing]);
		expect(controller.state).toBe('closed');
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/session/create')).toHaveLength(1);
	});

	test('switches microphone with replaceTrack and stops the previous device', async () => {
		const oldTrack = { kind: 'audio', enabled: true, stop: vi.fn(), addEventListener: vi.fn() } as unknown as MediaStreamTrack;
		const newTrack = { kind: 'audio', enabled: true, stop: vi.fn(), addEventListener: vi.fn() } as unknown as MediaStreamTrack;
		const stream = (track: MediaStreamTrack) => ({ getAudioTracks: () => [track], getTracks: () => [track] }) as MediaStream;
		const getUserMedia = vi.fn().mockResolvedValueOnce(stream(oldTrack)).mockResolvedValueOnce(stream(newTrack));
		installBrowserMedia(getUserMedia);
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/turn-credentials') return null;
			if (endpoint === 'calls/media/credential/refresh') return { mediaCredential: 'speaker-credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/session/create') return { participantId: 'participant-a', generation: 1, canPublish: true, mediaCredential: 'credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/tracks/publish') return { publicationId: 'publication-a', negotiation: { requiresImmediateRenegotiation: false, sessionDescription: null, trackErrors: [] } };
			if (endpoint === 'calls/media/tracks/activate') return undefined;
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: [] };
			throw new Error(`unexpected endpoint: ${endpoint}`);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		expect(oldTrack.enabled).toBe(true);
		await controller.switchMicrophone('new-device');

		expect(FakePeerConnection.instances[0]?.sender.track).toBe(newTrack);
		expect(oldTrack.stop).toHaveBeenCalled();
		expect(newTrack.enabled).toBe(true);
		expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({ audio: expect.objectContaining({ deviceId: { exact: 'new-device' } }) }));
	});

	test('stops acquired media when provider session creation fails', async () => {
		const track = { kind: 'audio', enabled: true, stop: vi.fn(), addEventListener: vi.fn() } as unknown as MediaStreamTrack;
		installBrowserMedia(vi.fn().mockResolvedValue({ getAudioTracks: () => [track], getTracks: () => [track] }));
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/turn-credentials') return null;
			if (endpoint === 'calls/media/credential/refresh') return { mediaCredential: 'speaker-credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/session/create') throw new Error('provider unavailable');
			throw new Error(`unexpected endpoint: ${endpoint}`);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });

		await expect(controller.connect()).rejects.toThrow('provider unavailable');
		expect(track.stop).toHaveBeenCalled();
		expect(controller.state).toBe('failed');
		expect(controller.failure).toBe('negotiation-failed');
	});

	test('detaches the microphone transceiver immediately when demoted to listener', async () => {
		const track = { kind: 'audio', enabled: true, readyState: 'live', stop: vi.fn(), addEventListener: vi.fn() } as unknown as MediaStreamTrack;
		installBrowserMedia(vi.fn().mockResolvedValue({ getAudioTracks: () => [track], getTracks: () => [track] }));
		apiMock.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/media/turn-credentials') return null;
			if (endpoint === 'calls/media/session/create') return { participantId: 'participant-a', generation: 1, canPublish: true, mediaCredential: 'credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
			if (endpoint === 'calls/media/tracks/publish') return { publicationId: 'pub-mic', negotiation: { requiresImmediateRenegotiation: false, sessionDescription: null, trackErrors: [] } };
			if (endpoint === 'calls/media/tracks/activate') return undefined;
			if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: [{ id: 'pub-mic', participantId: 'participant-a', mediaKind: 'audio', mediaSource: 'microphone' }] };
			throw new Error(`unexpected endpoint: ${endpoint}`);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		const transceiver = FakePeerConnection.instances[0]!.transceivers[0]!;

		controller.setRole('listener');
		await Promise.resolve();

		expect(track.stop).toHaveBeenCalled();
		expect(transceiver.sender.replaceTrack).toHaveBeenCalledWith(null);
		expect(transceiver.direction).toBe('inactive');
		expect(transceiver.stop).not.toHaveBeenCalled();
	});

	test('activates a published track only after applying the remote answer and connecting', async () => {
		const order: string[] = [];
		installBrowserMedia(vi.fn().mockResolvedValue(stream(makeTrack('audio'))));
		const baseImpl = apiMock.getMockImplementation()!;
		apiMock.mockImplementation(async (endpoint: string, body: unknown) => {
			if (endpoint === 'calls/media/tracks/publish' || endpoint === 'calls/media/tracks/activate') order.push(endpoint);
			return baseImpl(endpoint, body);
		});
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		expect(order).toEqual(['calls/media/tracks/publish', 'calls/media/tracks/activate']);
		await controller.close();
	});

	test('detaches microphone transceiver when server hard-stops publication so next unmute republishes cleanly', async () => {
		const tracks = [makeTrack('audio'), makeTrack('audio')];
		installBrowserMedia(vi.fn().mockResolvedValueOnce(stream(tracks[0])).mockResolvedValueOnce(stream(tracks[1])));
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		const firstPublishCalls = apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish');
		const firstPubId = (await apiMock.mock.results[apiMock.mock.calls.findIndex(([e]) => e === 'calls/media/tracks/publish')].value).publicationId;
		const firstTransceiver = FakePeerConnection.instances[0]!.transceivers[0]!;

		await controller.setMuted(true);
		controller.handlePublicationClosed(firstPubId);
		await controller.setMuted(false);

		expect(firstTransceiver.direction).toBe('inactive');
		expect(firstTransceiver.stop).not.toHaveBeenCalled();
		expect(apiMock.mock.calls.filter(([endpoint]) => endpoint === 'calls/media/tracks/publish')).toHaveLength(firstPublishCalls.length + 1);
		await controller.close();
	});

	test('replaces the sender with a live synthetic silence track on mute and stops it on unmute', async () => {
		const silenceTrack = makeTrack('audio');
		const stopSource = vi.fn();
		const closeContext = vi.fn().mockResolvedValue(undefined);
		const OrigAudioContext = globalThis.AudioContext;
		globalThis.AudioContext = class {
			createConstantSource() { return { offset: { value: 1 }, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: stopSource }; }
			createMediaStreamDestination() { return { stream: { getAudioTracks: () => [silenceTrack] } }; }
			resume() { return Promise.resolve(); }
			close = closeContext;
		} as unknown as typeof AudioContext;
		try {
			const first = makeTrack('audio');
			const second = makeTrack('audio');
			installBrowserMedia(vi.fn().mockResolvedValueOnce(stream(first)).mockResolvedValueOnce(stream(second)));
			const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
			await controller.connect();
			const sender = FakePeerConnection.instances[0]!.sender;

			await controller.setMuted(true);
			expect(first.stop).toHaveBeenCalledOnce();
			expect(sender.replaceTrack).toHaveBeenLastCalledWith(silenceTrack);
			expect(sender.track).toBe(silenceTrack);

			await controller.setMuted(false);
			expect(sender.replaceTrack).toHaveBeenLastCalledWith(second);
			expect(silenceTrack.stop).toHaveBeenCalledOnce();
			expect(stopSource).toHaveBeenCalledOnce();
			expect(closeContext).toHaveBeenCalledOnce();
			await controller.close();
		} finally {
			globalThis.AudioContext = OrigAudioContext;
		}
	});

	test('activates after the 1.5s waitForOutboundRtp timeout when no outbound packets are reported', async () => {
		vi.useFakeTimers();
		try {
			installBrowserMedia(vi.fn().mockResolvedValue(stream(makeTrack('audio'))));
			const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
			const origAddTransceiver = FakePeerConnection.prototype.addTransceiver;
			FakePeerConnection.prototype.addTransceiver = function (track: MediaStreamTrack | string, init?: RTCRtpTransceiverInit) {
				const tr = origAddTransceiver.call(this, track, init);
				(tr.sender as unknown as { getStats: () => Promise<Map<string, unknown>> }).getStats = vi.fn().mockResolvedValue(new Map([['out', { type: 'outbound-rtp', packetsSent: 0 }]]));
				return tr;
			};
			try {
				const connecting = controller.connect();
				await vi.advanceTimersByTimeAsync(1_400);
				expect(apiMock).not.toHaveBeenCalledWith('calls/media/tracks/activate', expect.anything());
				await vi.advanceTimersByTimeAsync(200);
				await connecting;
				expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/activate', expect.anything());
				await controller.close();
			} finally {
				FakePeerConnection.prototype.addTransceiver = origAddTransceiver;
			}
		} finally {
			vi.useRealTimers();
		}
	});

	test('clears stale video publicationId before skipping an ended video on reconnect', async () => {
		const audio = makeTrack('audio');
		const cam = makeTrack('video');
		installBrowserMedia(vi.fn().mockResolvedValueOnce(stream(audio)).mockResolvedValueOnce(stream(cam)));
		const controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker' });
		await controller.connect();
		await controller.startVideo('camera');
		const oldCamPubId = (await apiMock.mock.results.filter((_, idx) => apiMock.mock.calls[idx]?.[0] === 'calls/media/tracks/publish').at(-1)!.value).publicationId;

		// Simulate the camera track ending just before peer reconnection triggers republishLocalTracks.
		(cam as unknown as { readyState: string }).readyState = 'ended';
		apiMock.mockClear();
		FakePeerConnection.instances[0]!.connectionState = 'failed';
		FakePeerConnection.instances[0]!.dispatchEvent(new Event('connectionstatechange'));
		await vi.waitFor(() => expect(FakePeerConnection.instances).toHaveLength(2));
		await vi.waitFor(() => expect(apiMock).toHaveBeenCalledWith('calls/media/tracks/activate', expect.anything()));
		const activatedIds = apiMock.mock.calls.filter(([e]) => e === 'calls/media/tracks/activate').map(([, b]) => (b as { publicationId: string }).publicationId);
		expect(activatedIds).not.toContain(oldCamPubId);
		await controller.close();
	});

	test('performs bounded retry when remote subscribe partially omits a publication', async () => {
		vi.useFakeTimers();
		try {
			const remoteTrack = makeTrack('audio');
			installBrowserMedia(vi.fn());
			let subscribeCalls = 0;
			const onRemoteTrack = vi.fn();
			apiMock.mockImplementation(async (endpoint: string) => {
				if (endpoint === 'calls/media/turn-credentials') return null;
				if (endpoint === 'calls/media/session/create') return { participantId: 'listener-a', generation: 1, canPublish: false, mediaCredential: 'credential', credentialExpiresAt: new Date(Date.now() + 600_000).toISOString() };
				if (endpoint === 'calls/media/reconcile') return { roomRevision: 1, publications: [{ id: 'pub-remote', participantId: 'speaker-b', mediaKind: 'audio', mediaSource: 'microphone' }] };
				if (endpoint === 'calls/media/tracks/subscribe') {
					subscribeCalls += 1;
					if (subscribeCalls === 1) return { requiresImmediateRenegotiation: false, sessionDescription: null, subscriptions: [] };
					FakePeerConnection.instances[0]!.transceivers.push({ mid: '0', direction: 'recvonly', receiver: { track: remoteTrack }, sender: { track: null, replaceTrack: vi.fn() }, stop: vi.fn() } as unknown as FakePeerConnection['transceivers'][number]);
					return { requiresImmediateRenegotiation: true, sessionDescription: { type: 'offer', sdp: 'offer' }, subscriptions: [{ publicationId: 'pub-remote', mid: '0' }] };
				}
				if (endpoint === 'calls/media/renegotiate') return { requiresImmediateRenegotiation: false, sessionDescription: null };
				throw new Error(`unexpected endpoint: ${endpoint}`);
			});
			const controller = new CallsMediaController({ roomId: 'room-a', role: 'listener', onRemoteTrack });
			await controller.connect();
			expect(subscribeCalls).toBe(1);
			await vi.advanceTimersByTimeAsync(500);
			expect(subscribeCalls).toBe(2);
			expect(onRemoteTrack).toHaveBeenCalledWith(remoteTrack, expect.objectContaining({ id: 'pub-remote' }));
			await controller.close();
		} finally {
			vi.useRealTimers();
		}
	});

	test('re-mutes and detaches when a server publication-closed event arrives during microphone publish', async () => {
		const track = makeTrack('audio');
		installBrowserMedia(vi.fn().mockResolvedValue(stream(track)));
		const onMicrophoneClosed = vi.fn();
		const baseImpl = apiMock.getMockImplementation()!;
		let controller!: CallsMediaController;
		apiMock.mockImplementation(async (endpoint: string, body: unknown) => {
			const res = await baseImpl(endpoint, body);
			if (endpoint === 'calls/media/tracks/publish') {
				// Simulate moderator hard-stop arriving while publish/activate is still in flight.
				controller.handlePublicationClosed((res as { publicationId: string }).publicationId);
			}
			return res;
		});
		controller = new CallsMediaController({ roomId: 'room-a', role: 'speaker', onMicrophoneClosed });
		await controller.connect();
		expect(onMicrophoneClosed).toHaveBeenCalledOnce();
		expect(controller.localTrack).toBeNull();
		await controller.close();
	});
});
