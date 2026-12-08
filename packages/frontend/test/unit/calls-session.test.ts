/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { nextTick } from 'vue';
import type { CallsRemotePublication } from '@/utility/calls-media.js';

const fixture = vi.hoisted(() => {
	const prefer = {
		s: {
			callsAutoGainControl: true,
			callsNoiseSuppression: 'rnnoise' as const,
			callsInputSensitivity: -100,
			callsMicrophone: '',
			callsCamera: '',
			callsOutputDevice: '',
			callsInputVolume: 100,
			callsOutputVolume: 100,
		},
		commit: vi.fn((key: string, value: unknown) => {
			(prefer.s as Record<string, unknown>)[key] = value;
		}),
	};
	return ({
	policies: { canJoinCalls: true, canSpeakInCalls: true, canPublishCallsVideo: true, canShareCallsScreen: true },
	prefer,
	api: vi.fn(),
	audioGains: [] as Array<{ gain: { value: number }; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }>,
	audioSources: [] as Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }>,
	closeAudio: vi.fn(),
	resumeOutput: vi.fn(),
	toast: vi.fn(),
	playSound: vi.fn(),
	alert: vi.fn(),
	confirm: vi.fn(),
	popupMenu: vi.fn(),
	popup: vi.fn(),
	captureCamera: vi.fn(),
	keepalive: vi.fn(),
	connectionExists: false,
	connectingParticipant: false,
	connectMedia: vi.fn(),
	participantMuted: true,
	microphoneAvailable: true,
	setMuted: vi.fn(),
	heartbeat: vi.fn(),
	ready: vi.fn(),
	identifyParticipant: vi.fn(),
	role: 'listener' as 'listener' | 'host',
	revoked: [] as Array<(event: { reason: string; connectionId?: string; generation?: number }) => void>,
	muteEvents: [] as Array<(event: { participantId: string; isMuted: boolean; roomRevision: number; forced: boolean }) => void>,
	trackListenerRemovals: [] as Array<ReturnType<typeof vi.fn>>,
	revocationListenerRemovals: [] as Array<ReturnType<typeof vi.fn>>,
	connections: [] as Array<{ room: { value: { id: string; title: string; state: string; revision: number } }; endReason: { value: 'host-timeout' | null }; participants: { value: Array<{ id: string; userId: string; role: string; isMuted: boolean; joinedAt?: string }> }; refresh: ReturnType<typeof vi.fn> }>,
	volumeRegistry: {} as Record<string, unknown>,
	volumeGate: null as Promise<void> | null,
	volumeStores: [] as Array<{ key: string; def: { participantVolumes: { where: string; default: Record<string, number> } }; s: { participantVolumes: Record<string, number> }; set: ReturnType<typeof vi.fn> }>,
	remoteTrackCallbacks: [] as Array<(track: MediaStreamTrack, publication: CallsRemotePublication) => void>,
	controllers: [] as Array<{ connectionIdentity: { connectionId: string; generation: number }; replaceExisting: boolean; localTrack: { enabled: boolean } | null; setMuted: ReturnType<typeof vi.fn>; setRole: ReturnType<typeof vi.fn>; switchMicrophone: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; startVideo: ReturnType<typeof vi.fn>; stopVideo: ReturnType<typeof vi.fn>; setVideoQuality: ReturnType<typeof vi.fn>; setAutoGainControl: ReturnType<typeof vi.fn>; setNoiseSuppression: ReturnType<typeof vi.fn>; setInputVolume: ReturnType<typeof vi.fn>; setInputSensitivity: ReturnType<typeof vi.fn> }>,
	});
});

vi.mock('@/utility/sound.js', () => ({ playMisskeySfx: fixture.playSound }));
vi.mock('@/preferences.js', () => ({ prefer: fixture.prefer }));
vi.mock('@/lib/pizzax.js', () => ({
	Pizzax: class {
		public key: string;
		public def: { participantVolumes: { where: string; default: Record<string, number> } };
		public s: { participantVolumes: Record<string, number> };
		public r: { participantVolumes: { value: Record<string, number> } };
		public loaded: Promise<void>;
		public set: ReturnType<typeof vi.fn>;
		constructor(key: string, def: { participantVolumes: { where: string; default: Record<string, number> } }) {
			this.key = key;
			this.def = def;
			this.s = { participantVolumes: {} };
			this.r = { participantVolumes: { value: this.s.participantVolumes } };
			this.set = vi.fn(async (stateKey: string, value: Record<string, number>) => {
				this.s.participantVolumes = value;
				this.r.participantVolumes.value = value;
				fixture.volumeRegistry[stateKey] = value;
				await fixture.api('i/registry/set', { scope: ['client', this.key], key: stateKey, value });
			});
			fixture.volumeStores.push(this);
			this.loaded = this.load();
		}
		private async load(): Promise<void> {
			if (fixture.volumeGate != null) await fixture.volumeGate;
			const kvs = await fixture.api('i/registry/get-all', { scope: ['client', this.key] });
			const volumes = kvs != null && typeof kvs === 'object' && 'participantVolumes' in kvs ? kvs.participantVolumes : {};
			this.s.participantVolumes = volumes != null && typeof volumes === 'object' ? volumes as Record<string, number> : {};
			this.r.participantVolumes.value = this.s.participantVolumes;
		}
	},
}));
vi.mock('@/i.js', () => ({ $i: { id: 'user-a', policies: fixture.policies } }));
vi.mock('@/i18n.js', () => ({ i18n: {
	ts: { somethingHappened: 'Something went wrong', _calls: { videoFailed: 'Video failed', videoResolution: 'Resolution', videoSourceQuality: 'Source quality', videoFrameRate: 'Frame rate', connectedOnAnotherDevice: 'Connected on another device', switchDeviceConfirm: 'Disconnect the other device?', hostLeftRoomEnded: 'Host left; room ended' } },
	tsx: { _calls: { videoResolutionValue: ({ height }: { height: number }) => `${height}p`, videoFrameRateValue: ({ fps }: { fps: number }) => `${fps}fps` } },
} }));
vi.mock('@/os.js', () => ({ toast: fixture.toast, alert: fixture.alert, confirm: fixture.confirm, popupMenu: fixture.popupMenu, popup: fixture.popup }));
vi.mock('@/local-storage.js', () => ({ miLocalStorage: { getItemAsJson: () => null, removeItem: vi.fn() } }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: fixture.api, misskeyApiKeepalive: fixture.keepalive }));
vi.mock('@/utility/calls-media-core.js', () => ({ detectCallsMediaCapabilities: () => ({ secureContext: true, peerConnection: true, transceiver: true }) }));
vi.mock('@/composables/use-calls-room.js', async () => {
	const { ref } = await import('vue');
	return {
		retainCallsRoomConnection: (roomId: string) => {
			const connection = {
				room: ref({ id: roomId, title: 'Room', state: 'open', revision: 1 }),
				endReason: ref<'host-timeout' | null>(null),
				participants: ref(fixture.connectingParticipant ? [] : [{ id: 'participant-a', userId: 'user-a', role: fixture.role, isMuted: fixture.participantMuted, joinedAt: new Date().toISOString() }]),
				speakingParticipantIds: ref(new Set()),
				connected: ref(true),
				refresh: vi.fn(), dispose: vi.fn(), setMuted: fixture.setMuted, setSpeaking: vi.fn(), heartbeat: fixture.heartbeat, ready: fixture.ready, identifyParticipant: fixture.identifyParticipant,
				onTrackChange: () => { const remove = vi.fn(); fixture.trackListenerRemovals.push(remove); return remove; },
				onMute: (callback: typeof fixture.muteEvents[number]) => { fixture.muteEvents.push(callback); return vi.fn(); },
				onRevoked: (callback: typeof fixture.revoked[number]) => { fixture.revoked.push(callback); const remove = vi.fn(); fixture.revocationListenerRemovals.push(remove); return remove; },
			};
			fixture.connections.push(connection);
			return connection;
		},
	};
});
vi.mock('@/components/MkCallsSettings.vue', () => ({ default: {} }));
vi.mock('@/components/MkCallsScreenWindow.vue', () => ({ default: {} }));
vi.mock('@/components/MkCallsCameraPreviewDialog.vue', () => ({ default: {} }));
vi.mock('@/utility/calls-media.js', () => ({
	captureCallsCamera: fixture.captureCamera,
	CallsMediaController: class {
		public connectionIdentity: { connectionId: string; generation: number };
		public localTrack = fixture.microphoneAvailable ? { enabled: true } : null;
		public switchMicrophone = vi.fn(async () => { this.localTrack = { enabled: false }; });
		public startVideo = vi.fn().mockResolvedValue(undefined);
		public stopVideo = vi.fn().mockResolvedValue(undefined);
		public close = vi.fn().mockResolvedValue(undefined);
		public setVideoQuality = vi.fn().mockResolvedValue(undefined);
		public setAutoGainControl = vi.fn();
		public setNoiseSuppression = vi.fn();
		public setInputVolume = vi.fn();
		public setInputSensitivity = vi.fn();
		public reconcile = vi.fn().mockResolvedValue(undefined);
		public connect = vi.fn(async () => {
			if (fixture.connectionExists && !this.replaceExisting) throw Object.assign(new Error('Connection exists'), { code: 'CALLS_CONNECTION_EXISTS' });
			await fixture.connectMedia();
			this.onState?.('connected');
			this.onReady?.();
		});
		public setMuted = vi.fn().mockResolvedValue(undefined);
		public setRole = vi.fn();
		public replaceExisting: boolean;
		private onState?: (state: string) => void;
		private onReady?: () => void;
		constructor(options: { previousConnection?: { connectionId: string; generation: number }; replaceExisting?: boolean; onState?: (state: string) => void; onRemoteTrack?: typeof fixture.remoteTrackCallbacks[number]; onReady?: () => void }) {
			this.connectionIdentity = options.previousConnection ?? { connectionId: `device-${fixture.controllers.length}`, generation: 1 };
			this.replaceExisting = options.replaceExisting ?? false;
			this.onState = options.onState;
			this.onReady = options.onReady;
			fixture.controllers.push(this);
			if (options.onRemoteTrack != null) fixture.remoteTrackCallbacks.push(options.onRemoteTrack);
		}
	},
}));

let session: ReturnType<typeof import('@/utility/calls-session.js')['useCallsSession']>;

describe('Calls session device handoff', () => {
	beforeEach(async () => {
		vi.resetModules();
		vi.useFakeTimers();
		fixture.volumeRegistry = {};
		fixture.volumeGate = null;
		fixture.volumeStores.length = 0;
		fixture.api.mockReset().mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/rooms/join') return { id: 'participant-a', roomId: 'room-a', userId: 'user-a', role: fixture.role, isMuted: fixture.participantMuted };
			if (endpoint === 'i/registry/get-all') return { ...fixture.volumeRegistry };
			return {};
		});
		fixture.ready.mockClear();
		fixture.identifyParticipant.mockClear();
		fixture.toast.mockClear();
		fixture.playSound.mockClear();
		fixture.alert.mockClear();
		fixture.popupMenu.mockClear();
		fixture.popup.mockReset().mockReturnValue({ dispose: vi.fn() });
		fixture.captureCamera.mockReset();
		fixture.keepalive.mockClear();
		fixture.confirm.mockReset().mockResolvedValue({ canceled: true });
		fixture.connectionExists = false;
		fixture.connectingParticipant = false;
		fixture.connectMedia.mockReset();
		fixture.participantMuted = true;
		fixture.microphoneAvailable = true;
		fixture.setMuted.mockClear();
		fixture.heartbeat.mockClear();
		fixture.role = 'listener';
		Object.assign(fixture.policies, { canJoinCalls: true, canSpeakInCalls: true, canPublishCallsVideo: true, canShareCallsScreen: true });
		fixture.revoked.length = 0;
		fixture.trackListenerRemovals.length = 0;
		fixture.revocationListenerRemovals.length = 0;
		fixture.controllers.length = 0;
		fixture.connections.length = 0;
		fixture.remoteTrackCallbacks.length = 0;
		fixture.audioGains.length = 0;
		fixture.audioSources.length = 0;
		fixture.prefer.s.callsInputVolume = 100;
		fixture.prefer.s.callsOutputVolume = 100;
		fixture.prefer.s.callsMicrophone = '';
		fixture.prefer.s.callsCamera = '';
		fixture.prefer.s.callsOutputDevice = '';
		fixture.prefer.commit.mockClear();
		fixture.closeAudio.mockReset().mockResolvedValue(undefined);
		fixture.resumeOutput.mockReset().mockResolvedValue(undefined);
		vi.stubGlobal('AudioContext', class {
			state = 'running';
			onstatechange: (() => void) | null = null;
			resume = fixture.resumeOutput;
			close = fixture.closeAudio;
			createMediaStreamDestination() { return { stream: new MediaStream() }; }
			createMediaStreamSource() {
				const source = { connect: vi.fn(), disconnect: vi.fn() };
				fixture.audioSources.push(source);
				return source;
			}
			createGain() {
				const gain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
				fixture.audioGains.push(gain);
				return gain;
			}
		});
		Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { enumerateDevices: async () => [] } });
		session = (await import('@/utility/calls-session.js')).useCallsSession();
	});

	test.each([false, true])('fetches one participant snapshot after joining (alreadyParticipant=%s)', async alreadyParticipant => {
		await session.join('room-a', alreadyParticipant);
		const refresh = fixture.connections[0].refresh;
		expect(refresh).toHaveBeenCalledOnce();
		if (!alreadyParticipant) {
			const joinIndex = fixture.api.mock.calls.findIndex(([endpoint]) => endpoint === 'calls/rooms/join');
			expect(joinIndex).toBeGreaterThanOrEqual(0);
			expect(refresh.mock.invocationCallOrder[0]).toBeGreaterThan(fixture.api.mock.invocationCallOrder[joinIndex]);
		}
	});

	test('keeps provisional membership out of the participant list until media is ready', async () => {
		fixture.connectingParticipant = true;
		let complete!: () => void;
		fixture.connectMedia.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
		const joining = session.join('room-a', false);
		await vi.waitFor(() => expect(fixture.connectMedia).toHaveBeenCalled());
		expect(session.participants.value).toEqual([]);
		expect(session.myParticipant.value?.id).toBe('participant-a');
		expect(fixture.identifyParticipant).toHaveBeenCalledWith('participant-a');
		expect(fixture.ready).not.toHaveBeenCalled();
		complete();
		await joining;
		await vi.waitFor(() => expect(fixture.ready).toHaveBeenCalledWith('device-0', 1));
		expect(session.participants.value).toEqual([]);
	});

	test.each([false, true])('waits for remote playback before announcing readiness (autoplay blocked: %s)', async blocked => {
		let startPlayback!: () => void;
		const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementationOnce(() => blocked
			? Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'))
			: new Promise<void>(resolve => { startPlayback = resolve; }));
		const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		fixture.connectMedia.mockImplementationOnce(() => {
			fixture.remoteTrackCallbacks[0](Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack,
				{ id: 'remote-audio', participantId: 'participant-b', mediaKind: 'audio', mediaSource: 'microphone' });
		});
		try {
			await session.join('room-a', false);
			expect(fixture.ready).not.toHaveBeenCalled();
			if (blocked) {
				await vi.waitFor(() => expect(session.needsAudioResume.value).toBe(true));
				play.mockResolvedValue();
				await session.resumeAudio();
			} else {
				startPlayback();
			}
			await vi.waitFor(() => expect(fixture.ready).toHaveBeenCalledWith('device-0', 1));
			await session.leave();
		} finally {
			play.mockRestore();
			pause.mockRestore();
		}
	});

	test('plays join, participant changes and leave sounds without sounding the initial snapshot', async () => {
		fixture.api.mockImplementation(async (endpoint: string) => {
			if (endpoint === 'calls/rooms/join') fixture.connections[0].participants.value.push({ id: 'participant-c', userId: 'user-c', role: 'listener', isMuted: true });
			return {};
		});
		await session.join('room-a', false);
		await nextTick();
		expect(fixture.playSound.mock.calls).toEqual([['callsJoin']]);
		const connection = fixture.connections[0];
		connection.participants.value.push({ id: 'participant-b', userId: 'user-b', role: 'listener', isMuted: true });
		await nextTick();
		expect(fixture.playSound).toHaveBeenLastCalledWith('callsParticipantJoin');
		const count = fixture.playSound.mock.calls.length;
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, isMuted: participant.userId === 'user-b' ? false : participant.isMuted }));
		await nextTick();
		expect(fixture.playSound).toHaveBeenCalledTimes(count);
		connection.participants.value = connection.participants.value.filter(participant => participant.userId !== 'user-b');
		await nextTick();
		expect(fixture.playSound).toHaveBeenLastCalledWith('callsParticipantLeave');
		await session.leave();
		await nextTick();
		expect(fixture.playSound.mock.calls).toEqual([['callsJoin'], ['callsParticipantJoin'], ['callsParticipantLeave'], ['callsLeave']]);
	});

	test('plays microphone sounds once for local toggles and moderator changes', async () => {
		fixture.role = 'host';
		fixture.participantMuted = false;
		await session.join('room-a', false);
		fixture.playSound.mockClear();
		await session.toggleMute();
		await nextTick();
		const connection = fixture.connections[0];
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, isMuted: true }));
		await nextTick();
		expect(fixture.playSound.mock.calls).toEqual([['callsMute']]);
		await session.toggleMute();
		await nextTick();
		expect(fixture.playSound).toHaveBeenLastCalledWith('callsUnmute');
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, isMuted: false }));
		await nextTick();
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, isMuted: true }));
		await nextTick();
		expect(fixture.playSound.mock.calls).toEqual([['callsMute'], ['callsUnmute'], ['callsMute']]);
	});

	test('does not play join or leave sounds when a device handoff is cancelled', async () => {
		fixture.connectionExists = true;
		await session.join('room-a', true);
		await nextTick();
		expect(fixture.playSound).not.toHaveBeenCalled();
	});

	test.each(['camera', 'screen'] as const)('a denied %s permission prevents capture and publication', async source => {
		fixture.role = 'host';
		fixture.policies[source === 'camera' ? 'canPublishCallsVideo' : 'canShareCallsScreen'] = false;
		await session.join('room-a', false);
		await session.toggleVideo(source);
		expect(fixture.captureCamera).not.toHaveBeenCalled();
		expect(fixture.controllers[0].startVideo).not.toHaveBeenCalled();
		expect(session.controls.value[source === 'camera' ? 'canPublishVideo' : 'canShareScreen']).toBe(false);
	});

	test('a host without speaking permission keeps video controls but cannot unmute', async () => {
		fixture.role = 'host';
		fixture.policies.canSpeakInCalls = false;
		await session.join('room-a', false);
		expect(session.controls.value.canSpeak).toBe(false);
		expect(session.controls.value.canPublishVideo).toBe(true);
		await session.toggleMute();
		expect(fixture.setMuted).not.toHaveBeenCalled();
	});

	test('keeps elapsed time from joining through reconnection and resets it after leaving', async () => {
		const startedAt = new Date('2026-10-05T00:00:00Z');
		vi.setSystemTime(startedAt);
		expect(session.elapsedTime.value).toBeNull();
		const idleTimerCount = vi.getTimerCount();
		await session.join('room-a', false);
		expect(session.elapsedTime.value).toBe('00:00');
		await vi.advanceTimersByTimeAsync(59_000);
		expect(session.elapsedTime.value).toBe('00:59');
		await vi.advanceTimersByTimeAsync(1000);
		expect(session.elapsedTime.value).toBe('01:00');

		const connection = fixture.connections[0];
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, isMuted: false }));
		await nextTick();
		fixture.revoked[0]({ reason: 'stale-generation', ...fixture.controllers[0].connectionIdentity });
		await vi.advanceTimersByTimeAsync(0);
		expect(fixture.controllers).toHaveLength(2);
		expect(session.elapsedTime.value).toBe('01:00');
		// The next tick catches up after a background tab's timers are delayed.
		vi.setSystemTime(startedAt.getTime() + 3_660_000);
		await vi.advanceTimersByTimeAsync(1000);
		expect(session.elapsedTime.value).toBe('01:01:01');

		await session.leave();
		await nextTick();
		expect(session.elapsedTime.value).toBeNull();
		expect(vi.getTimerCount()).toBe(idleTimerCount);
		await session.join('room-b', false);
		expect(session.elapsedTime.value).toBe('00:00');
	});

	test('closes only a removed video window and closes all remaining windows on leaving', async () => {
		const { nextTick } = await import('vue');
		fixture.popup.mockImplementation(() => ({ dispose: vi.fn() }));
		await session.join('room-a', false);
		const first = new MediaStream();
		const second = new MediaStream();
		session.localVideos.value = new Map([['camera', first], ['screen', second]]);
		await nextTick();
		await session.showScreenWindow(first, 'Camera');
		await session.showScreenWindow(second, 'Screen');
		const [firstWindow, secondWindow] = fixture.popup.mock.results.map(result => result.value);
		session.localVideos.value = new Map([['screen', second]]);
		await nextTick();
		expect(session.screenWindows.has(first)).toBe(false);
		expect(session.screenWindows.has(second)).toBe(true);
		expect(firstWindow.dispose).toHaveBeenCalledOnce();
		expect(secondWindow.dispose).not.toHaveBeenCalled();
		await session.leave();
		expect(session.screenWindows.size).toBe(0);
		expect(secondWindow.dispose).toHaveBeenCalledOnce();
	});

	test('does not fetch user profiles on joining or participant updates', async () => {
		await session.join('room-a', false);
		const connection = fixture.connections[0];
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, isMuted: false }));
		connection.participants.value.push({ id: 'participant-b', userId: 'user-b', role: 'listener', isMuted: true });
		await nextTick();
		expect(fixture.api.mock.calls.filter(([endpoint]) => endpoint === 'users/show')).toHaveLength(0);
	});

	test('applies moderator mute updates to the microphone and still allows self unmute', async () => {
		fixture.role = 'host';
		fixture.participantMuted = false;
		await session.join('room-a', false);
		const controller = fixture.controllers[0];
		const connection = fixture.connections[0];
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, isMuted: true }));
		await nextTick();
		expect(session.muted.value).toBe(true);
		expect(controller.setMuted).toHaveBeenLastCalledWith(true);
		await session.toggleMute();
		expect(controller.setMuted).toHaveBeenLastCalledWith(false);
		expect(fixture.setMuted).toHaveBeenLastCalledWith(false);
	});

	test('ignores a stale mute echo after a rapid mute/unmute toggle', async () => {
		fixture.role = 'host';
		fixture.participantMuted = true;
		await session.join('room-a', false);
		const controller = fixture.controllers[0];
		const connection = fixture.connections[0];
		controller.setMuted.mockClear();
		await session.toggleMute();
		expect(session.muted.value).toBe(false);
		await session.toggleMute();
		expect(session.muted.value).toBe(true);
		// Delayed server echo for the first unmute arrives after the user already muted again.
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, isMuted: false }));
		await nextTick();
		expect(session.muted.value).toBe(true);
		expect(controller.setMuted).toHaveBeenLastCalledWith(true);
		// Matching echo clears the pending local mute so later moderator updates apply normally.
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, isMuted: true }));
		await nextTick();
		expect(session.muted.value).toBe(true);
	});

	test('joins with zero capture devices muted and retries capture when unmuting', async () => {
		fixture.role = 'host';
		fixture.participantMuted = false;
		fixture.microphoneAvailable = false;
		await session.join('room-a', false);
		expect(session.isActive.value).toBe(true);
		expect(session.mediaState.value).toBe('connected');
		expect(session.microphones.value).toEqual([]);
		expect(session.muted.value).toBe(true);
		expect(fixture.setMuted).toHaveBeenCalledWith(true);
		fixture.controllers[0].setMuted.mockClear().mockRejectedValueOnce(new DOMException('No microphone', 'NotFoundError'));
		await session.toggleMute();
		expect(session.muted.value).toBe(true);
		expect(session.isActive.value).toBe(true);
		expect(fixture.alert).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
		await session.toggleMute();
		expect(fixture.controllers[0].setMuted.mock.calls).toEqual([[false], [false]]);
		expect(session.muted.value).toBe(false);
		expect(fixture.setMuted).toHaveBeenLastCalledWith(false);
	});

	test('waits for capture to resume before announcing unmute and ignores repeated clicks', async () => {
		fixture.role = 'host';
		await session.join('room-a', false);
		fixture.setMuted.mockClear();
		let resumeCapture!: () => void;
		fixture.controllers[0].setMuted.mockClear().mockImplementationOnce(() => new Promise<void>(resolve => { resumeCapture = resolve; }));
		const unmuting = session.toggleMute();
		await session.toggleMute();
		expect(fixture.controllers[0].setMuted).toHaveBeenCalledOnce();
		expect(session.muted.value).toBe(true);
		expect(fixture.setMuted).not.toHaveBeenCalled();
		resumeCapture();
		await unmuting;
		expect(session.muted.value).toBe(false);
		expect(fixture.setMuted).toHaveBeenLastCalledWith(false);
		await session.toggleMute();
		expect(fixture.controllers[0].setMuted).toHaveBeenLastCalledWith(true);
		expect(session.muted.value).toBe(true);
		expect(fixture.setMuted).toHaveBeenLastCalledWith(true);
	});

	test('adjusts only the selected user audio, retains volume for replacement tracks and clears it on leaving', async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
		const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		try {
			await session.join('room-a', false);
			session.participants.value.push(
				{ ...session.participants.value[0], id: 'participant-b', userId: 'user-b' },
				{ ...session.participants.value[0], id: 'participant-c', userId: 'user-c' },
			);
			const receive = (id: string, participantId: string) => {
				const track = Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack;
				fixture.remoteTrackCallbacks[0](track, { id, participantId, mediaKind: 'audio', mediaSource: 'microphone' });
				return fixture.audioGains.at(-1)!;
			};
			const audioB = receive('publication-b', 'participant-b');
			const audioC = receive('publication-c', 'participant-c');
			session.setOutputVolume(50);
			expect(audioB.gain.value).toBe(0.5);
			session.setOutputVolume(100);
			expect(audioB.gain.value).toBe(1);
			session.setParticipantVolume('user-b', 25);
			expect(audioB.gain.value).toBe(0.25);
			expect(audioC.gain.value).toBe(1);
			const replacementB = receive('publication-b', 'participant-b');
			expect(replacementB.gain.value).toBe(0.25);
			expect(audioB.disconnect).toHaveBeenCalledOnce();
			session.setParticipantVolume('user-b', 0);
			expect(audioC.gain.value).toBe(1);
			expect(session.getParticipantVolume('user-b')).toBe(0);
			expect(replacementB.gain.value).toBe(0);
			await session.resumeAudio();
			expect(replacementB.gain.value).toBe(0);
			session.setParticipantVolume('user-b', 100);
			expect(replacementB.gain.value).toBe(1);
			await session.leave();
			expect(document.querySelector('audio')).toBeNull();
			expect(session.getParticipantVolume('user-b')).toBe(100);
			expect(fixture.volumeRegistry.participantVolumes).not.toHaveProperty('user-b');
		} finally {
			play.mockRestore();
			pause.mockRestore();
		}
	});

	test('saves participant volume to the account registry and restores it on the next playback', async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
		const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		const receive = (participantId: string, publicationId: string) => {
			const track = Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack;
			fixture.remoteTrackCallbacks.at(-1)!(track, { id: publicationId, participantId, mediaKind: 'audio', mediaSource: 'microphone' });
			return fixture.audioGains.at(-1)!;
		};
		try {
			await session.join('room-a', false);
			expect(fixture.volumeStores[0].key).toBe('calls');
			expect(fixture.volumeStores[0].def.participantVolumes.where).toBe('account');
			expect(fixture.api).toHaveBeenCalledWith('i/registry/get-all', { scope: ['client', 'calls'] });
			session.participants.value.push({ ...session.participants.value[0], id: 'participant-b', userId: 'user-b' });
			const first = receive('participant-b', 'publication-b');
			session.setParticipantVolume('user-b', 0);
			expect(fixture.api).toHaveBeenCalledWith('i/registry/set', {
				scope: ['client', 'calls'],
				key: 'participantVolumes',
				value: { 'user-b': 0 },
			});
			session.setParticipantVolume('user-b', 40);
			expect(first.gain.value).toBe(0.4);
			expect(fixture.prefer.commit).not.toHaveBeenCalledWith('callsParticipantVolumes', expect.anything());
			await session.leave();

			vi.resetModules();
			const reloaded = (await import('@/utility/calls-session.js')).useCallsSession();
			await reloaded.join('room-a', false);
			reloaded.participants.value.push({ ...reloaded.participants.value[0], id: 'participant-b', userId: 'user-b' });
			const again = receive('participant-b', 'publication-b-again');
			expect(again.gain.value).toBe(0.4);
			expect(reloaded.getParticipantVolume('user-b')).toBe(40);
			await reloaded.leave();
		} finally {
			play.mockRestore();
			pause.mockRestore();
		}
	});

	test('does not play a saved participant at full volume before the registry load finishes', async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
		const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		let releaseLoad!: () => void;
		fixture.volumeGate = new Promise<void>(resolve => { releaseLoad = resolve; });
		fixture.volumeRegistry.participantVolumes = { 'user-b': 40 };
		let gain: { value: number } | undefined;
		fixture.connectMedia.mockImplementationOnce(() => {
			session.participants.value.push({ ...session.participants.value[0], id: 'participant-b', userId: 'user-b' });
			const track = Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack;
			fixture.remoteTrackCallbacks.at(-1)!(track, { id: 'publication-b', participantId: 'participant-b', mediaKind: 'audio', mediaSource: 'microphone' });
			gain = fixture.audioGains.at(-1)!.gain;
		});
		try {
			const joining = session.join('room-a', false);
			await vi.waitFor(() => expect(gain).toBeDefined());
			expect(gain!.value).toBe(0);
			releaseLoad();
			await joining;
			expect(gain!.value).toBe(0.4);
			await session.leave();
		} finally {
			play.mockRestore();
			pause.mockRestore();
		}
	});

	test('keeps every saved participant volume instead of dropping old ones', async () => {
		await session.join('room-a', false);
		for (let index = 0; index < 101; index++) session.setParticipantVolume(`user-${index}`, index === 100 ? 0 : 10);
		const saved = fixture.volumeRegistry.participantVolumes as Record<string, number>;
		expect(Object.keys(saved)).toHaveLength(101);
		expect(saved['user-0']).toBe(10);
		expect(saved['user-100']).toBe(0);
		await session.leave();
	});

	test('sets each screen audio volume independently from the microphone and cleans up on leave', async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
		const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		try {
			await session.join('room-a', false);
			session.participants.value.push({ ...session.participants.value[0], id: 'participant-b', userId: 'user-b' });
			const receive = (id: string, screenPublicationId?: string) => {
				const track = Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack;
				fixture.remoteTrackCallbacks[0](track, { id, participantId: 'participant-b', mediaKind: 'audio', mediaSource: screenPublicationId == null ? 'microphone' : 'screen', screenPublicationId });
				return { track, gain: fixture.audioGains.at(-1)! };
			};
			const microphone = receive('microphone');
			const first = receive('audio-a', 'screen-a');
			const second = receive('audio-b', 'screen-b');
			expect(session.screenAudioIds.value).toEqual(new Set(['screen-a', 'screen-b']));
			session.setScreenVolume('screen-a', 25);
			session.setScreenVolume('screen-b', 75);
			session.setParticipantVolume('user-b', 50);
			expect(first.gain.gain.value).toBe(0.25);
			expect(second.gain.gain.value).toBe(0.75);
			expect(microphone.gain.gain.value).toBe(0.5);
			const replacement = receive('audio-a', 'screen-a');
			expect(replacement.gain.gain.value).toBe(0.25);
			replacement.track.dispatchEvent(new Event('ended'));
			expect(session.screenAudioIds.value).toEqual(new Set(['screen-b']));
			expect(second.gain.disconnect).not.toHaveBeenCalled();
			await session.leave();
			expect(document.querySelector('audio')).toBeNull();
			expect(session.getScreenVolume('screen-a')).toBe(100);
			expect(session.screenAudioIds.value.size).toBe(0);
		} finally {
			play.mockRestore();
			pause.mockRestore();
		}
	});

	test('adds and stops individual screen shares from settings while other shares remain active', async () => {
		fixture.role = 'host';
		await session.join('room-a', true);
		const stream = { getVideoTracks: () => [{ label: 'Window A' }] } as MediaStream;
		session.localVideos.value = new Map([['screen-a', stream], ['screen-b', stream]]);
		expect(session.controls.value.screenOn).toBe(true);
		session.openScreenSettings(new MouseEvent('click'));
		const menu = fixture.popupMenu.mock.calls[0][0];
		await menu[3].action();
		expect(fixture.controllers[0].startVideo).toHaveBeenCalledWith('screen', undefined, { height: 1080, frameRate: 30 });
		expect(fixture.controllers[0].stopVideo).not.toHaveBeenCalled();
		await menu[4].action();
		expect(fixture.controllers[0].stopVideo).toHaveBeenCalledWith('screen', 'screen-a');
	});

	test('sends a heartbeat with the current connection every 30 seconds and stops after leaving', async () => {
		await session.join('room-a', false);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(fixture.heartbeat).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(fixture.heartbeat).toHaveBeenCalledWith('device-0', 1);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(fixture.heartbeat).toHaveBeenCalledTimes(2);
		await session.leave();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(fixture.heartbeat).toHaveBeenCalledTimes(2);
	});

	test('notifies participants and closes media when the host timeout ends the room', async () => {
		await session.join('room-a', false);
		const target = session.room.value!;
		// The lifecycle event applies its reason before the ended state.
		fixture.connections[0].endReason.value = 'host-timeout';
		fixture.connections[0].room.value = { ...target, state: 'ended' };
		await vi.waitFor(() => expect(session.currentRoomId.value).toBeNull());
		expect(fixture.toast).toHaveBeenCalledWith('Host left; room ended');
		expect(fixture.controllers[0].close).toHaveBeenCalled();
	});

	test.each([false, true])('camera is only published after preview confirmation (confirmed: %s)', async confirmed => {
		fixture.role = 'host';
		await session.join('room-a', true);
		const track = { stop: vi.fn() };
		const stream = { getTracks: () => [track] };
		fixture.captureCamera.mockResolvedValue(stream);
		const enabling = session.toggleVideo('camera');
		await vi.waitFor(() => expect(fixture.popup).toHaveBeenCalled());
		expect(fixture.controllers[0].startVideo).not.toHaveBeenCalled();
		fixture.popup.mock.calls[0][2].done(confirmed);
		await enabling;
		if (confirmed) {
			expect(fixture.controllers[0].startVideo).toHaveBeenCalledWith('camera', undefined, { height: 720, frameRate: 30 }, stream);
			expect(track.stop).not.toHaveBeenCalled();
		} else {
			expect(fixture.controllers[0].startVideo).not.toHaveBeenCalled();
			expect(track.stop).toHaveBeenCalled();
		}
	});

	test('leaving while previewing stops the camera without publishing it', async () => {
		fixture.role = 'host';
		await session.join('room-a', true);
		const track = { stop: vi.fn() };
		fixture.captureCamera.mockResolvedValue({ getTracks: () => [track] });
		const enabling = session.toggleVideo('camera');
		await vi.waitFor(() => expect(fixture.popup).toHaveBeenCalled());
		await session.leave();
		await enabling;
		expect(track.stop).toHaveBeenCalled();
		expect(fixture.controllers[0].startVideo).not.toHaveBeenCalled();
	});

	test('reconnecting while previewing stops the camera and closes the preview', async () => {
		fixture.role = 'host';
		await session.join('room-a', true);
		const track = { stop: vi.fn() };
		const dispose = vi.fn();
		fixture.popup.mockReturnValue({ dispose });
		fixture.captureCamera.mockResolvedValue({ getTracks: () => [track] });
		const enabling = session.toggleVideo('camera');
		await vi.waitFor(() => expect(fixture.popup).toHaveBeenCalled());
		fixture.revoked[0]({ reason: 'stale-generation', ...fixture.controllers[0].connectionIdentity });
		await enabling;
		await vi.waitFor(() => expect(fixture.controllers).toHaveLength(2));
		expect(track.stop).toHaveBeenCalled();
		expect(dispose).toHaveBeenCalled();
		expect(fixture.controllers[0].startVideo).not.toHaveBeenCalled();
		expect(session.controls.value.busy).toBe(false);
	});

	test('saves devices before joining and switches the microphone during a call', async () => {
		await session.setDevice('microphone', 'usb-microphone');
		await session.setDevice('camera', 'usb-camera');
		expect(session.getAudioSettings()).toMatchObject({ microphoneId: 'usb-microphone', cameraId: 'usb-camera' });
		const { prefer } = await import('@/preferences.js');
		expect(prefer.commit).toHaveBeenCalledWith('callsMicrophone', 'usb-microphone');
		expect(prefer.commit).toHaveBeenCalledWith('callsCamera', 'usb-camera');
		fixture.role = 'host';
		await session.join('room-a', true);
		await session.setDevice('microphone', 'headset');
		expect(fixture.controllers[0].switchMicrophone).toHaveBeenLastCalledWith('headset');
		await session.leave();
		expect(session.getAudioSettings()).toMatchObject({ microphoneId: 'headset', cameraId: 'usb-camera' });
	});

	test.each([false, true])('starts audio within the join gesture before awaiting a saved output device (switching rooms: %s)', async switchingRooms => {
		const original = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'setSinkId');
		const setSinkId = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', { configurable: true, value: setSinkId });
		const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
		vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		try {
			vi.resetModules();
			session = (await import('@/utility/calls-session.js')).useCallsSession();
			if (switchingRooms) await session.join('room-a', false);
			play.mockClear();
			fixture.resumeOutput.mockClear();
			let restoreOutput!: () => void;
			setSinkId.mockImplementationOnce(() => new Promise<void>(resolve => { restoreOutput = resolve; }));
			let inGesture = true;
			play.mockImplementation(function (this: HTMLMediaElement) {
				return this.muted || inGesture ? Promise.resolve() : Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
			});
			const joining = session.join(switchingRooms ? 'room-b' : 'room-a', false);
			inGesture = false;
			expect(play).toHaveBeenCalledOnce();
			expect(fixture.resumeOutput).toHaveBeenCalledOnce();
			restoreOutput();
			await joining;
			for (const id of ['first', 'second']) {
				fixture.remoteTrackCallbacks.at(-1)!(Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack,
					{ id, participantId: id, mediaKind: 'audio', mediaSource: 'microphone' });
			}
			await Promise.resolve();
			expect(session.needsAudioResume.value).toBe(false);
			expect(play.mock.contexts.filter(element => element instanceof HTMLMediaElement && !element.muted)).toHaveLength(1);
		} finally {
			await session.leave();
			play.mockRestore();
			if (original) Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', original);
			else delete (HTMLMediaElement.prototype as Partial<HTMLMediaElement>).setSinkId;
		}
	});

	test('reuses the unlocked mixed output when additional speakers arrive', async () => {
		const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValueOnce(new DOMException('Autoplay blocked', 'NotAllowedError')).mockResolvedValue(undefined);
		vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		await session.join('room-a', false);
		const receive = (id: string) => fixture.remoteTrackCallbacks[0](Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack,
			{ id, participantId: id, mediaKind: 'audio', mediaSource: 'microphone' });
		receive('first');
		await vi.waitFor(() => expect(session.needsAudioResume.value).toBe(true));
		await session.resumeAudio();
		const element = document.querySelector('audio');
		const stream = element?.srcObject;
		play.mockImplementation(function (this: HTMLMediaElement) {
			return this.muted ? Promise.resolve() : Promise.reject(new DOMException('A new playback would be blocked', 'NotAllowedError'));
		});
		receive('second');
		receive('third');
		await Promise.resolve();
		expect([...document.querySelectorAll('audio')].filter(audio => !audio.muted)).toHaveLength(1);
		expect([...document.querySelectorAll('audio')].filter(audio => audio.muted)).toHaveLength(3);
		expect(element?.srcObject).toBe(stream);
		expect(fixture.audioSources).toHaveLength(3);
		for (const source of fixture.audioSources) expect(source.disconnect).not.toHaveBeenCalled();
		expect(play.mock.contexts.filter(element => element instanceof HTMLMediaElement && !element.muted)).toHaveLength(2);
		expect(session.needsAudioResume.value).toBe(false);
		await session.leave();
		expect(fixture.closeAudio).toHaveBeenCalledOnce();
		expect(document.querySelectorAll('audio')).toHaveLength(0);
	});

	test('an old track ending does not remove the replacement publication', async () => {
		vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
		vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		await session.join('room-a', false);
		const publication = { id: 'screen-audio', participantId: 'participant-b', mediaKind: 'audio', mediaSource: 'screen', screenPublicationId: 'screen' } as const;
		const old = Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack;
		const replacement = Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack;
		fixture.remoteTrackCallbacks[0](old, publication);
		fixture.remoteTrackCallbacks[0](replacement, publication);
		old.dispatchEvent(new Event('ended'));
		expect(session.screenAudioIds.value.has('screen')).toBe(true);
		expect(document.querySelector('audio')).not.toBeNull();
		await session.leave();
	});

	test('starts playback even when restoring the output device fails', async () => {
		const original = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'setSinkId');
		const setSinkId = vi.fn().mockRejectedValueOnce(new DOMException('Output unavailable', 'NotFoundError')).mockResolvedValue(undefined);
		Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', { configurable: true, value: setSinkId });
		const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
		vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		try {
			vi.resetModules();
			session = (await import('@/utility/calls-session.js')).useCallsSession();
			await session.join('room-a', true);
			play.mockClear();
			fixture.remoteTrackCallbacks[0](Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack, { id: 'audio', participantId: 'participant-a', mediaKind: 'audio', mediaSource: 'microphone' });
			await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
			expect(session.needsAudioResume.value).toBe(false);
			await session.leave();
		} finally {
			if (original) Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', original);
			else delete (HTMLMediaElement.prototype as Partial<HTMLMediaElement>).setSinkId;
		}
	});

	test('routes existing and new remote audio to the selected output device', async () => {
		const original = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'setSinkId');
		const setSinkId = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', { configurable: true, value: setSinkId });
		const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
		vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
		try {
			vi.resetModules();
			session = (await import('@/utility/calls-session.js')).useCallsSession();
			await session.join('room-a', true);
			const receive = (id: string) => fixture.remoteTrackCallbacks[0](Object.assign(new EventTarget(), { kind: 'audio' }) as MediaStreamTrack, { id, participantId: 'participant-a', mediaKind: 'audio', mediaSource: 'microphone' });
			receive('first');
			await session.setDevice('output', 'headphones');
			expect(setSinkId).toHaveBeenLastCalledWith('headphones');
			receive('second');
			expect(setSinkId).toHaveBeenLastCalledWith('headphones');
			expect(session.getAudioSettings().outputDeviceId).toBe('headphones');
			await session.leave();
		} finally {
			play.mockRestore();
			if (original) Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', original);
			else delete (HTMLMediaElement.prototype as Partial<HTMLMediaElement>).setSinkId;
		}
	});

	test('microphone settings select suppression modes and retain the previous mode on failure', async () => {
		fixture.role = 'host';
		await session.join('room-a', true);
		await session.openDeviceMenu('microphone', new MouseEvent('click'));
		await fixture.popupMenu.mock.calls[0][0].at(-1).action();
		const settings = fixture.popup.mock.calls[0][1];
		expect(settings.getSettings().noiseSuppression).toBe('rnnoise');
		await settings.setAutoGainControl(false);
		expect(fixture.controllers[0].setAutoGainControl).toHaveBeenLastCalledWith(false);
		expect(settings.getSettings().autoGainControl).toBe(false);
		const { prefer } = await import('@/preferences.js');
		expect(prefer.commit).toHaveBeenCalledWith('callsAutoGainControl', false);
		await settings.setNoiseSuppression('webrtc');
		expect(fixture.controllers[0].setNoiseSuppression).toHaveBeenLastCalledWith('webrtc');
		expect(settings.getSettings().noiseSuppression).toBe('webrtc');
		const error = new Error('Unsupported audio constraint');
		const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		fixture.controllers[0].setNoiseSuppression.mockRejectedValueOnce(error);
		await settings.setNoiseSuppression('rnnoise');
		expect(settings.getSettings().noiseSuppression).toBe('webrtc');
		expect(fixture.alert).toHaveBeenCalledWith({ type: 'error', text: 'Something went wrong' });
		expect(log).toHaveBeenCalledWith('[Calls] Noise suppression change failed', error);
		log.mockRestore();
	});

	test('input sensitivity is applied immediately and reused on reconnection', async () => {
		fixture.role = 'host';
		await session.join('room-a', true);
		await session.openAudioSettings();
		const settings = fixture.popup.mock.calls[0][1];
		settings.setInputVolume(150);
		expect(fixture.controllers[0].setInputVolume).toHaveBeenLastCalledWith(150);
		settings.setInputSensitivity(-45);
		expect(fixture.controllers[0].setInputSensitivity).toHaveBeenLastCalledWith(-45);
		expect(settings.getSettings().inputSensitivity).toBe(-45);
		fixture.revoked[0]({ reason: 'stale-generation', ...fixture.controllers[0].connectionIdentity });
		await vi.waitFor(() => expect(fixture.controllers).toHaveLength(2));
		expect(fixture.controllers[1].setInputSensitivity).toHaveBeenCalledWith(-45);
		expect(fixture.controllers[1].setInputVolume).toHaveBeenCalledWith(150);
	});

	test('screen quality menu updates the sender and retains the previous selection on failure', async () => {
		fixture.role = 'host';
		await session.join('room-a', true);
		session.openScreenSettings(new MouseEvent('click'));
		await fixture.popupMenu.mock.calls[0][0][0].children[0].action();
		expect(fixture.controllers[0].setVideoQuality).toHaveBeenCalledWith('screen', { height: 480, frameRate: 30 });
		expect(session.videoQuality.value.screen).toEqual({ height: 480, frameRate: 30 });
		session.openScreenSettings(new MouseEvent('click'));
		const qualityMenu = fixture.popupMenu.mock.calls[1][0];
		expect(qualityMenu[0].children[5].text).toBe('Source quality');
		await qualityMenu[0].children[5].action();
		await qualityMenu[1].children[5].action();
		expect(fixture.controllers[0].setVideoQuality).toHaveBeenLastCalledWith('screen', { height: 'source', frameRate: 144 });
		expect(session.videoQuality.value.screen).toEqual({ height: 'source', frameRate: 144 });
		const error = new Error('Constraints not supported');
		const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		fixture.controllers[0].setVideoQuality.mockRejectedValueOnce(error);
		session.openScreenSettings(new MouseEvent('click'));
		await fixture.popupMenu.mock.calls[2][0][0].children[2].action();
		expect(session.videoQuality.value.screen).toEqual({ height: 'source', frameRate: 144 });
		expect(fixture.alert).toHaveBeenCalledWith({ type: 'error', text: 'Video failed' });
		expect(log).toHaveBeenCalledWith('[Calls] screen quality change failed', error);
		log.mockRestore();
	});

	test.each(['host', 'listener'] as const)('page-close leaves as %s with the current device identity', async role => {
		fixture.role = role;
		await session.join('room-a', true);
		window.dispatchEvent(new Event('pagehide'));
		expect(fixture.keepalive).toHaveBeenCalledWith('calls/rooms/leave', expect.objectContaining({ roomId: 'room-a', ...fixture.controllers[0].connectionIdentity }));
		const params = fixture.keepalive.mock.calls.at(-1)![1];
		expect(params.reconnectToken).toEqual(expect.any(String));
	});

	test.each(['host', 'listener'] as const)('warns before reloading while participating as %s without disconnecting', async role => {
		fixture.role = role;
		// Use the DOM target signature rather than the combined window/worker overloads.
		const eventTarget: EventTarget = window;
		const addListener = vi.spyOn(eventTarget, 'addEventListener');
		const removeListener = vi.spyOn(eventTarget, 'removeEventListener');
		expect(addListener.mock.calls.some(([type]) => type === 'beforeunload')).toBe(false);
		await session.join('room-a', true);
		const listener = addListener.mock.calls.find(([type]) => type === 'beforeunload')![1] as EventListener;
		const event = new Event('beforeunload', { cancelable: true });
		listener(event);
		expect(event.defaultPrevented).toBe(true);
		expect(event.returnValue).toBe('');
		expect(session.isActive.value).toBe(true);
		expect(fixture.controllers[0].close).not.toHaveBeenCalled();
		expect(fixture.keepalive).not.toHaveBeenCalled();
		await session.leave();
		expect(removeListener).toHaveBeenCalledWith('beforeunload', listener);
		addListener.mockRestore();
		removeListener.mockRestore();
	});

	test('a failed server leave reports the error while keeping local media disconnected', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		fixture.role = 'host';
		await session.join('room-a', true);
		const error = new Error('Unable to leave');
		fixture.api.mockRejectedValueOnce(error);
		await session.leave();
		expect(session.currentRoomId.value).toBeNull();
		expect(fixture.controllers[0].close).toHaveBeenCalledOnce();
		expect(fixture.alert).toHaveBeenCalledWith({ type: 'error', text: 'Something went wrong' });
		expect(log).toHaveBeenCalledWith('[Calls] Disconnect request failed', error);
		log.mockRestore();
	});

	test('leave returns with media disconnected while server and media cleanup are still pending', async () => {
		fixture.role = 'host';
		await session.join('room-a', true);
		let finishServer!: (value: unknown) => void;
		let finishCleanup!: () => void;
		fixture.api.mockImplementationOnce(() => new Promise(resolve => { finishServer = resolve; }));
		fixture.controllers[0].close.mockImplementationOnce(() => new Promise<void>(resolve => { finishCleanup = resolve; }));
		await session.leave();
		expect(session.currentRoomId.value).toBeNull();
		expect(session.isActive.value).toBe(false);
		expect(fixture.controllers[0].close).toHaveBeenCalledOnce();
		finishServer({});
		finishCleanup();
	});

	test('removes session listeners and closes media on leave', async () => {
		await session.join('room-a', true);
		await session.leave();

		expect(fixture.controllers[0].close).toHaveBeenCalledOnce();
		expect(fixture.trackListenerRemovals[0]).toHaveBeenCalledOnce();
		expect(fixture.revocationListenerRemovals[0]).toHaveBeenCalledOnce();
	});

	test.each([true, false])('only replaces the existing device when confirmation is accepted (canceled: %s)', async canceled => {
		fixture.connectionExists = true;
		fixture.role = 'host';
		fixture.participantMuted = false;
		fixture.confirm.mockResolvedValue({ canceled });
		session.replacedRoomId.value = 'room-a';
		await session.join('room-a', true, undefined, true);
		expect(fixture.confirm).toHaveBeenCalledWith({ type: 'warning', text: 'Disconnect the other device?' });
		expect(session.isActive.value).toBe(!canceled);
		expect(session.replacedRoomId.value).toBe(canceled ? 'room-a' : null);
		expect(fixture.controllers).toHaveLength(canceled ? 1 : 2);
		if (!canceled) expect(fixture.controllers[1].replaceExisting).toBe(true);
		expect(fixture.setMuted).toHaveBeenCalledTimes(canceled ? 0 : 1);
		expect(fixture.api).not.toHaveBeenCalledWith('calls/rooms/leave', expect.anything());
	});

	afterEach(async () => {
		await session.leave();
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	test('the old device stops locally without leaving or ending the shared room', async () => {
		fixture.role = 'host';
		await session.join('room-a', true);
		const controller = fixture.controllers[0];
		fixture.api.mockClear();
		fixture.revoked[0]({ reason: 'replaced', ...controller.connectionIdentity });
		await Promise.resolve();
		expect(session.isActive.value).toBe(false);
		expect(session.currentRoomId.value).toBeNull();
		expect(session.replacedRoomId.value).toBe('room-a');
		expect(controller.close).toHaveBeenCalledOnce();
		expect(fixture.controllers).toHaveLength(1);
		expect(fixture.api).not.toHaveBeenCalled();
		expect(fixture.toast).toHaveBeenCalledWith('Connected on another device');
	});

	test('the new device ignores revocation addressed to an old connection', async () => {
		await session.join('room-a', true);
		fixture.revoked[0]({ reason: 'replaced', connectionId: 'old-device', generation: 1 });
		expect(session.isActive.value).toBe(true);
		expect(fixture.controllers[0].close).not.toHaveBeenCalled();
		expect(fixture.toast).not.toHaveBeenCalled();
	});

	test('reconnecting clears stopped video previews and pending video controls', async () => {
		await session.join('room-a', true);
		session.localVideos.value = new Map([['camera', {} as MediaStream], ['screen', {} as MediaStream]]);
		session.videoBusy.value = true;
		fixture.revoked[0]({ reason: 'stale-generation', ...fixture.controllers[0].connectionIdentity });
		await vi.waitFor(() => expect(fixture.controllers).toHaveLength(2));
		expect(session.localVideos.value.size).toBe(0);
		expect(session.videoBusy.value).toBe(false);
	});

	test('lost live state recovers with the existing connection identity', async () => {
		await session.join('room-a', true);
		const identity = fixture.controllers[0].connectionIdentity;
		fixture.revoked[0]({ reason: 'stale-generation', ...identity });
		await vi.waitFor(() => expect(fixture.controllers).toHaveLength(2));
		expect(fixture.controllers[1].connectionIdentity).toEqual(identity);
		fixture.connections[0].participants.value = [];
		await nextTick();
		expect(session.myParticipant.value?.id).toBe('participant-a');
		expect(fixture.playSound.mock.calls).toEqual([['callsJoin']]);
		expect(session.isActive.value).toBe(true);
		expect(session.replacedRoomId.value).toBeNull();
	});

	test.each(['host', 'speaker'])('a listener promoted to %s keeps media connected and muted', async role => {
		await session.join('room-a', false);
		const connection = fixture.connections[fixture.connections.length - 1];
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, role }));
		await nextTick();
		expect(fixture.controllers).toHaveLength(1);
		expect(fixture.controllers[0].close).not.toHaveBeenCalled();
		expect(fixture.controllers[0].setRole).toHaveBeenCalledWith(role);
		expect(session.muted.value).toBe(true);
		expect(session.isHost.value).toBe(role === 'host');
		await session.leave();
		expect(fixture.api).toHaveBeenCalledWith(role === 'host' ? 'calls/rooms/end' : 'calls/rooms/leave', expect.objectContaining({ roomId: 'room-a' }));
	});

	test('the previous host leaves without ending the room after transfer', async () => {
		fixture.role = 'host';
		await session.join('room-a', false);
		const connection = fixture.connections[fixture.connections.length - 1];
		connection.participants.value = connection.participants.value.map(participant => ({ ...participant, role: 'speaker' }));
		await nextTick();
		expect(session.isHost.value).toBe(false);
		await session.leave();
		expect(fixture.api).toHaveBeenCalledWith('calls/rooms/leave', expect.objectContaining({ roomId: 'room-a' }));
		expect(fixture.api).not.toHaveBeenCalledWith('calls/rooms/end', expect.anything());
	});

	test.each(['host', 'listener'] as const)('explicit %s exit sends its connection identity', async role => {
		fixture.role = role;
		await session.join('room-a', true);
		const identity = fixture.controllers[0].connectionIdentity;
		await session.leave();
		const endpoint = role === 'host' ? 'calls/rooms/end' : 'calls/rooms/leave';
		expect(fixture.api).toHaveBeenCalledWith(endpoint, { roomId: 'room-a', ...identity, ...(role === 'host' ? { expectedRevision: 1 } : {}) });
		const leaveCallIndex = fixture.api.mock.calls.findIndex(([calledEndpoint]) => calledEndpoint === endpoint);
		expect(fixture.controllers[0].close.mock.invocationCallOrder[0]).toBeLessThan(fixture.api.mock.invocationCallOrder[leaveCallIndex]);
	});

	test('honors a moderator forced mute arriving while toggleMute is still unmuting', async () => {
		fixture.role = 'host';
		fixture.participantMuted = true;
		await session.join('room-a', false);
		const controller = fixture.controllers[0];
		let finishUnmute!: () => void;
		controller.setMuted.mockImplementationOnce(() => new Promise<void>(resolve => { finishUnmute = resolve; }));

		const unmuting = session.toggleMute();
		await vi.waitFor(() => expect(finishUnmute).toBeTypeOf('function'));

		// Simulate moderator forcing mute at the same revision while controller.setMuted(false) is still in flight.
		fixture.muteEvents.at(-1)!({ participantId: 'participant-a', isMuted: true, roomRevision: 1, forced: true });
		await nextTick();

		finishUnmute();
		await unmuting;
		expect(session.muted.value).toBe(true);
		expect(controller.setMuted).toHaveBeenLastCalledWith(true);
	});

	test('applies forced moderator mute over pendingLocalMute while ignoring delayed self-unmute echoes', async () => {
		fixture.role = 'host';
		fixture.participantMuted = true;
		await session.join('room-a', false);
		const controller = fixture.controllers[0];
		await session.toggleMute();
		expect(session.muted.value).toBe(false);

		// A moderator forced mute (forced=true) overrides pendingLocalMute=false even at the same revision.
		fixture.muteEvents.at(-1)!({ participantId: 'participant-a', isMuted: true, roomRevision: 1, forced: true });
		await nextTick();
		expect(session.muted.value).toBe(true);
		expect(controller.setMuted).toHaveBeenLastCalledWith(true);

		// User unmutes then immediately mutes before the server echoes the unmute (revision advances to 2).
		await session.toggleMute();
		await session.toggleMute();
		expect(session.muted.value).toBe(true);
		const callCountBeforeEcho = controller.setMuted.mock.calls.length;
		fixture.muteEvents.at(-1)!({ participantId: 'participant-a', isMuted: false, roomRevision: 2, forced: false });
		await nextTick();
		// Delayed self-unmute echo must NOT re-open the microphone.
		expect(session.muted.value).toBe(true);
		expect(controller.setMuted).toHaveBeenCalledTimes(callCountBeforeEcho);
	});

	test('stale toggleMute from a previous room does not clear muteBusy or pendingLocalMute in a new room', async () => {
		fixture.role = 'host';
		fixture.participantMuted = true;
		await session.join('room-a', false);
		const firstController = fixture.controllers[0];
		let finishFirstUnmute!: () => void;
		firstController.setMuted.mockImplementationOnce(() => new Promise<void>(resolve => { finishFirstUnmute = resolve; }));

		const firstToggle = session.toggleMute();
		await vi.waitFor(() => expect(finishFirstUnmute).toBeTypeOf('function'));

		// Leave room A and join room B while room A's toggleMute is still in flight.
		await session.leave();
		await session.join('room-b', false);
		const secondController = fixture.controllers[1];
		let finishSecondUnmute!: () => void;
		secondController.setMuted.mockImplementationOnce(() => new Promise<void>(resolve => { finishSecondUnmute = resolve; }));
		const secondToggle = session.toggleMute();
		await vi.waitFor(() => expect(finishSecondUnmute).toBeTypeOf('function'));
		const secondSetMutedCalls = secondController.setMuted.mock.calls.length;

		// Room A's stale toggleMute completes: room B must remain busy so a concurrent toggleMute is ignored.
		finishFirstUnmute();
		await firstToggle;
		await session.toggleMute();
		expect(secondController.setMuted).toHaveBeenCalledTimes(secondSetMutedCalls);

		finishSecondUnmute();
		await secondToggle;
		expect(session.muted.value).toBe(false);
	});
});
