/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computed, ref, shallowRef, watch } from 'vue';
import type * as Misskey from 'misskey-js';
import type { CallsMediaFailure, CallsMediaState, CallsRemotePublication, CallsVideoSource } from '@/utility/calls-media.js';
import { retainCallsRoomConnection } from '@/composables/use-calls-room.js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import { alert, confirm, popup, toast } from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { CallsAudioOutput } from '@/utility/calls-audio-output.js';
import { createCallsDeviceSettings } from '@/utility/calls-devices.js';
import { CallsMediaController, captureCallsCamera } from '@/utility/calls-media.js';
import { detectCallsMediaCapabilities, normalizeCallsMediaError } from '@/utility/calls-media-core.js';
import { openCallsAudioSettingsDialog, openCallsDeviceMenu, openCallsScreenSettingsMenu } from '@/utility/calls-menus.js';
import { createCallsParticipantVolumeManager } from '@/utility/calls-participant-volumes.js';
import { createCallsReconnectManager } from '@/utility/calls-reconnect.js';
import { callsScreenWindows, clearCallsScreenWindow, clearCallsScreenWindows, showCallsScreenWindow } from '@/utility/calls-screen-window.js';
import { playMisskeySfx } from '@/utility/sound.js';

type CallsRoomConnection = ReturnType<typeof retainCallsRoomConnection>;

const currentRoomId = ref<string | null>(null);
const connection = shallowRef<CallsRoomConnection | null>(null);
const media = shallowRef<CallsMediaController | null>(null);
const mediaState = ref<CallsMediaState>('idle');
const mediaFailure = ref<CallsMediaFailure | null>(null);
const mediaReady = ref(false);
const sessionParticipant = shallowRef<Misskey.entities.CallsParticipant | null>(null);
const muted = ref(false);
const muteBusy = ref(false);
const joining = ref(false);
const replacedRoomId = ref<string | null>(null);
const inputLevel = ref(-100);
const inputTransmitting = ref(false);
const needsAudioResume = ref(false);
const speakerRequestResult = ref<'rejected' | null>(null);
const localVideos = shallowRef(new Map<string, MediaStream>());
const screenVolumes = shallowRef(new Map<string, number>());
const screenAudioIds = shallowRef(new Set<string>());
const remoteVideos = shallowRef(new Map<string, { participantId: string; source: CallsVideoSource; stream: MediaStream }>());
const videoBusy = ref(false);
const elapsedTime = ref<string | null>(null);
const canShareScreen = typeof navigator.mediaDevices?.getDisplayMedia === 'function';

let audioOutput: CallsAudioOutput | null = null;
let audioPlayback = Promise.resolve();
const remoteAudio = new Map<string, { participantId: string; track: MediaStreamTrack; screenPublicationId?: string }>();
let removeTrackListener: (() => void) | null = null;
let removeRevokedListener: (() => void) | null = null;
let sessionGeneration = 0;
let sessionSoundActive = false;
let cancelingSpeakerRequest = false;
let pendingLocalMute: boolean | null = null;
let pendingLocalMuteTimer: number | null = null;
let reconcileRetryTimer: number | null = null;
let cancelCameraPreview: (() => void) | null = null;

const reconnect = createCallsReconnectManager();
const participantVolumes = createCallsParticipantVolumeManager(applyParticipantVolumes);

const room = computed(() => connection.value?.room.value ?? null);
const participants = computed(() => connection.value?.participants.value ?? []);
const speakingParticipantIds = computed(() => connection.value?.speakingParticipantIds.value ?? new Set<string>());
const connected = computed(() => connection.value?.connected.value ?? false);
const myParticipant = computed(() => participants.value.find(participant => participant.userId === $i?.id) ?? sessionParticipant.value);
const isActive = computed(() => currentRoomId.value != null && myParticipant.value != null && room.value?.state === 'open');
const isHost = computed(() => myParticipant.value?.role === 'host');
const canSpeak = computed(() => $i?.policies.canJoinCalls === true && $i.policies.canSpeakInCalls);
const isSpeaker = computed(() => myParticipant.value?.role === 'host' || myParticipant.value?.role === 'speaker');
const canPublishVideo = computed(() => isSpeaker.value && $i?.policies.canJoinCalls === true && $i.policies.canPublishCallsVideo === true);
const canShareScreenMedia = computed(() => isSpeaker.value && $i?.policies.canJoinCalls === true && $i.policies.canShareCallsScreen === true);

const devices = createCallsDeviceSettings({
	getMedia: () => media.value,
	getAudioOutput: () => audioOutput,
	hasLocalCamera: () => localVideos.value.has('camera'),
	isSpeaker: () => isSpeaker.value,
	isJoining: () => joining.value,
	isVideoBusy: () => videoBusy.value,
	setVideoBusy: busy => { videoBusy.value = busy; },
	canPublishVideo: () => canPublishVideo.value,
	canShareScreen: () => canShareScreenMedia.value,
	onOutputVolumeChange: applyParticipantVolumes,
});

const videos = computed(() => [
	...[...localVideos.value].map(([id, stream]) => ({ id: `local-${id}`, participantId: myParticipant.value?.id ?? '', source: id === 'camera' ? 'camera' as const : 'screen' as const, stream, local: true })),
	...[...remoteVideos.value].map(([id, video]) => ({ id, ...video, local: false })),
]);

const controls = computed(() => ({
	role: myParticipant.value?.role ?? 'listener',
	canSpeak: isSpeaker.value && canSpeak.value,
	canPublishVideo: canPublishVideo.value,
	canShareScreen: canShareScreenMedia.value,
	muted: muted.value,
	muteBusy: muteBusy.value,
	cameraOn: localVideos.value.has('camera'),
	screenOn: [...localVideos.value.keys()].some(id => id !== 'camera'),
	status: mediaState.value,
	busy: videoBusy.value,
	joining: joining.value,
	screenSupported: canShareScreen,
	speakerRequestEnabled: canSpeak.value && room.value?.mode === 'stage',
	speakerRequested: myParticipant.value?.speakerRequestedAt != null,
}));

function clearReconcileRetry(): void {
	if (reconcileRetryTimer != null) {
		window.clearTimeout(reconcileRetryTimer);
		reconcileRetryTimer = null;
	}
}

function scheduleMediaReconcile(retry = true): void {
	const controller = media.value;
	if (controller == null) return;
	void controller.reconcile().catch(error => {
		if (media.value !== controller) return;
		if (retry) {
			clearReconcileRetry();
			reconcileRetryTimer = window.setTimeout(() => {
				reconcileRetryTimer = null;
				scheduleMediaReconcile(false);
			}, 1_000);
			return;
		}
		console.error('[Calls] Media reconciliation failed', error);
		toast(i18n.ts._calls.mediaFailed);
	});
}

function clearPendingLocalMute(): void {
	pendingLocalMute = null;
	if (pendingLocalMuteTimer != null) {
		window.clearTimeout(pendingLocalMuteTimer);
		pendingLocalMuteTimer = null;
	}
}

function trackPendingLocalMute(nextMuted: boolean): void {
	clearPendingLocalMute();
	pendingLocalMute = nextMuted;
	pendingLocalMuteTimer = window.setTimeout(() => {
		pendingLocalMute = null;
		pendingLocalMuteTimer = null;
	}, 5_000);
}

function resetInputMeter(): void {
	inputLevel.value = -100;
	inputTransmitting.value = false;
}

function disposeConnection(): void {
	removeTrackListener?.();
	removeRevokedListener?.();
	removeTrackListener = null;
	removeRevokedListener = null;
	connection.value?.dispose();
	connection.value = null;
}

function removeRemoteTrack(publicationId: string): void {
	audioOutput?.remove(publicationId);
	remoteAudio.delete(publicationId);
	screenAudioIds.value = new Set([...remoteAudio.values()].flatMap(item => item.screenPublicationId == null ? [] : [item.screenPublicationId]));
	const next = new Map(remoteVideos.value);
	next.delete(publicationId);
	remoteVideos.value = next;
}

function getScreenVolume(publicationId: string): number {
	return screenVolumes.value.get(publicationId) ?? 100;
}

function setScreenVolume(publicationId: string, volume: number): void {
	screenVolumes.value = new Map(screenVolumes.value).set(publicationId, Math.max(0, Math.min(100, volume)));
	applyParticipantVolumes();
}

function applyParticipantVolumes(): void {
	const output = devices.outputVolume.value / 100;
	for (const [id, { participantId, screenPublicationId }] of remoteAudio) {
		if (screenPublicationId != null) {
			audioOutput?.setVolume(id, output * (getScreenVolume(screenPublicationId) / 100));
			continue;
		}
		if (!participantVolumes.ready) {
			audioOutput?.setVolume(id, 0);
			continue;
		}
		const participant = participants.value.find(item => item.id === participantId);
		audioOutput?.setVolume(id, output * (participant == null ? 1 : participantVolumes.get(participant.userId) / 100));
	}
}

function startAudioPlayback(): void {
	if (audioOutput != null) return;
	const output = new CallsAudioOutput(suspended => { needsAudioResume.value = suspended; });
	audioOutput = output;
	// Safari needs both play() and resume() within the join gesture, before network awaits.
	audioPlayback = Promise.all([
		output.play(),
		devices.supportsOutputDevice
			? output.setSinkId(devices.selectedOutputDevice.value).catch(error => {
				console.warn('[Calls] Saved output device unavailable; using default output', error);
			})
			: undefined,
	]).then(() => {
		if (audioOutput === output) needsAudioResume.value = false;
	}).catch(error => {
		if (audioOutput !== output) return;
		console.warn('[Calls] Audio playback failed', error);
		needsAudioResume.value = true;
	});
}

function addRemoteTrack(track: MediaStreamTrack, publication: CallsRemotePublication): void {
	removeRemoteTrack(publication.id);
	if (track.kind === 'video' && publication.mediaSource !== 'microphone') {
		remoteVideos.value = new Map(remoteVideos.value).set(publication.id, { participantId: publication.participantId, source: publication.mediaSource, stream: new MediaStream([track]) });
		track.addEventListener('ended', () => {
			if (remoteVideos.value.get(publication.id)?.stream.getVideoTracks()[0] === track) removeRemoteTrack(publication.id);
		}, { once: true });
		return;
	}
	if (track.kind !== 'audio') return;
	audioOutput?.add(publication.id, track);
	remoteAudio.set(publication.id, { participantId: publication.participantId, track, screenPublicationId: publication.screenPublicationId });
	if (publication.screenPublicationId != null) screenAudioIds.value = new Set(screenAudioIds.value).add(publication.screenPublicationId);
	applyParticipantVolumes();
	track.addEventListener('ended', () => {
		if (remoteAudio.get(publication.id)?.track === track) removeRemoteTrack(publication.id);
	}, { once: true });
}

async function connectMedia(generation: number, previousConnection?: { connectionId: string; generation: number }, replaceExisting = false): Promise<void> {
	const participant = myParticipant.value;
	const targetRoomId = currentRoomId.value;
	if (participant == null || targetRoomId == null) return;
	await media.value?.close().catch(() => undefined);
	if (generation !== sessionGeneration) return;
	mediaReady.value = false;
	const isCurrent = (controller: CallsMediaController) => generation === sessionGeneration && media.value === controller;
	const controller = new CallsMediaController({
		roomId: targetRoomId,
		role: participant.role,
		canUseMicrophone: canSpeak.value,
		previousConnection,
		replaceExisting,
		onState: (state, failure) => {
			if (!isCurrent(controller)) return;
			mediaState.value = state;
			mediaFailure.value = failure;
			if (state !== 'connected') mediaReady.value = false;
		},
		onRemoteTrack: (track, publication) => { if (isCurrent(controller)) addRemoteTrack(track, publication); },
		onStats: (_stats, speaking) => connection.value?.setSpeaking(speaking),
		onReady: () => {
			if (!isCurrent(controller)) return;
			mediaReady.value = true;
			void announceMediaReady(controller, generation);
		},
		onNoiseSuppressionChanged: mode => { if (isCurrent(controller)) devices.noiseSuppression.value = mode; },
		onInputLevel: (level, transmitting) => { if (isCurrent(controller)) { inputLevel.value = level; inputTransmitting.value = transmitting; } },
		onLocalTrack: (_source, track, id) => {
			if (!isCurrent(controller)) return;
			const next = new Map(localVideos.value);
			if (track == null) next.delete(id);
			else next.set(id, new MediaStream([track]));
			localVideos.value = next;
		},
		onRemoteRemoved: removeRemoteTrack,
		onError: error => {
			console.error('[Calls] Video connection failed', error);
			void alert({ type: 'error', text: i18n.ts._calls.videoFailed });
		},
	});
	media.value = controller;
	await controller.setMuted(muted.value);
	await devices.applyToController(controller);
	await controller.connect(devices.selectedMicrophone.value || undefined);
	if (!isCurrent(controller)) {
		await controller.close().catch(() => undefined);
		return;
	}
	if (participant.role !== 'listener' && controller.localTrack === null) {
		muted.value = true;
		if (!participant.isMuted) {
			trackPendingLocalMute(true);
			connection.value?.setMuted(true);
		}
	}
	await controller.setMuted(muted.value);
	if (participant.role !== 'listener') await devices.loadDevices();
}

async function clearSession(): Promise<void> {
	if (sessionSoundActive) playMisskeySfx('callsLeave');
	sessionSoundActive = false;
	cancelCameraPreview?.();
	clearCallsScreenWindows();
	sessionGeneration += 1;
	screenVolumes.value = new Map();
	screenAudioIds.value = new Set();
	const controller = media.value;
	media.value = null;
	mediaReady.value = false;
	sessionParticipant.value = null;
	disposeConnection();
	currentRoomId.value = null;
	mediaState.value = 'idle';
	resetInputMeter();
	mediaFailure.value = null;
	clearPendingLocalMute();
	clearReconcileRetry();
	muted.value = false;
	muteBusy.value = false;
	videoBusy.value = false;
	for (const id of remoteAudio.keys()) removeRemoteTrack(id);
	remoteAudio.clear();
	const output = audioOutput;
	audioOutput = null;
	audioPlayback = Promise.resolve();
	const closingOutput = output?.close();
	localVideos.value = new Map();
	remoteVideos.value = new Map();
	needsAudioResume.value = false;
	await Promise.all([controller?.close().catch(() => undefined), closingOutput]);
}

function attachConnection(roomId: string): CallsRoomConnection {
	disposeConnection();
	const next = retainCallsRoomConnection(roomId);
	connection.value = next;
	removeTrackListener = next.onTrackChange(() => { scheduleMediaReconcile(); });
	removeRevokedListener = next.onRevoked(event => {
		const identity = media.value?.connectionIdentity;
		if (event.connectionId != null && (identity?.connectionId !== event.connectionId || identity.generation !== event.generation)) return;
		if (event.reason === 'replaced') {
			replacedRoomId.value = roomId;
			reconnect.dismiss();
			void clearSession();
			toast(i18n.ts._calls.connectedOnAnotherDevice);
			return;
		}
		if (event.reason === 'stale-generation') { void reconnectMedia(); return; }
		if (event.reason === 'moderation' && room.value?.state === 'open') { void handleModerationRevoke(); return; }
		void clearSession();
	});
	return next;
}

async function handleModerationRevoke(): Promise<void> {
	const currentConnection = connection.value;
	if (myParticipant.value?.role !== 'listener' && currentConnection != null) {
		await currentConnection.refresh().catch(() => undefined);
	}
	if (connection.value !== currentConnection) return;
	if (myParticipant.value?.role === 'listener' && room.value?.state === 'open') await reconnectMedia();
	else await clearSession();
}

async function join(roomId: string, alreadyParticipant: boolean, reconnectToken?: string, startMuted = false): Promise<void> {
	if (joining.value) return;
	const capabilities = detectCallsMediaCapabilities();
	if (!capabilities.secureContext || !capabilities.peerConnection || !capabilities.transceiver) {
		mediaState.value = 'failed';
		mediaFailure.value = 'unsupported';
		throw new Error('Calls is not supported by this browser');
	}

	joining.value = true;
	let joinedNow = false;
	let generation = sessionGeneration;
	const volumeStore = participantVolumes.ensureLoaded();
	try {
		const leaving = currentRoomId.value != null && currentRoomId.value !== roomId ? leave() : null;
		startAudioPlayback();
		if (leaving != null) await leaving;
		generation = ++sessionGeneration;
		currentRoomId.value = roomId;
		const next = attachConnection(roomId);
		const participant = await misskeyApi('calls/rooms/join', { roomId, reconnectToken });
		joinedNow = !alreadyParticipant;
		sessionParticipant.value = participant;
		next.identifyParticipant(participant.id);
		await next.refresh();
		if (myParticipant.value == null) throw new Error('Calls participant state was not created');
		muted.value = myParticipant.value.isMuted || (startMuted && myParticipant.value.role !== 'listener');
		try {
			await connectMedia(generation);
		} catch (error) {
			if (typeof error !== 'object' || error == null || !('code' in error) || error.code !== 'CALLS_CONNECTION_EXISTS') throw error;
			mediaFailure.value = null;
			const { canceled } = await confirm({ type: 'warning', text: i18n.ts._calls.switchDeviceConfirm });
			if (generation !== sessionGeneration) return;
			if (canceled) { await clearSession(); return; }
			await connectMedia(generation, undefined, true);
		}
		if (generation !== sessionGeneration) return;
		await volumeStore.loaded.catch(error => { console.warn('[Calls] Participant volume load failed', error); });
		if (generation !== sessionGeneration) return;
		if (!sessionSoundActive) playMisskeySfx('callsJoin');
		sessionSoundActive = true;
		replacedRoomId.value = null;
		if (startMuted && myParticipant.value != null && myParticipant.value.role !== 'listener' && !myParticipant.value.isMuted && pendingLocalMute !== true) {
			trackPendingLocalMute(true);
			next.setMuted(true);
		}
		reconnect.dismiss();
	} catch (error) {
		if (generation !== sessionGeneration) return;
		if (joinedNow) await misskeyApi('calls/rooms/leave', { roomId }).catch(() => undefined);
		await clearSession();
		throw error;
	} finally {
		joining.value = false;
	}
}

async function reconnectMedia(): Promise<void> {
	if (!isActive.value) return;
	cancelCameraPreview?.();
	clearReconcileRetry();
	const generation = ++sessionGeneration;
	const controller = media.value;
	const identity = controller?.connectionIdentity ?? undefined;
	media.value = null;
	localVideos.value = new Map();
	for (const id of remoteAudio.keys()) removeRemoteTrack(id);
	remoteVideos.value = new Map();
	videoBusy.value = false;
	await controller?.close().catch(() => undefined);
	if (generation !== sessionGeneration) return;
	await connectMedia(generation, identity).catch(error => {
		console.error('[Calls] Media reconnection failed', error);
	});
}

async function leave(): Promise<void> {
	const targetRoom = room.value;
	const targetRoomId = currentRoomId.value;
	const targetIsHost = isHost.value;
	const identity = media.value?.connectionIdentity;
	if (targetRoomId == null) return;
	reconnect.dismiss();
	void clearSession();
	const request = targetIsHost && targetRoom?.state === 'open'
		? misskeyApi('calls/rooms/end', { roomId: targetRoomId, expectedRevision: targetRoom.revision, ...(identity ?? {}) })
		: misskeyApi('calls/rooms/leave', { roomId: targetRoomId, ...(identity ?? {}) });
	void request.catch(error => {
		console.error('[Calls] Disconnect request failed', error);
		void alert({ type: 'error', text: i18n.ts.somethingHappened });
	});
}

async function resumeRecentRoom(): Promise<void> {
	const candidate = reconnect.candidate.value;
	if (candidate == null || reconnect.roomState.value !== 'open') return;
	if (candidate.expiresAt <= Date.now()) { reconnect.dismiss(); return; }
	await join(candidate.roomId, false, candidate.reconnectToken);
}

async function toggleMute(): Promise<void> {
	const controller = media.value;
	if (!isSpeaker.value || !canSpeak.value || joining.value || muteBusy.value || controller == null) return;
	const nextMuted = !muted.value;
	muteBusy.value = true;
	trackPendingLocalMute(nextMuted);
	try {
		await controller.setMuted(nextMuted);
		if (media.value !== controller) return;
		muted.value = nextMuted;
		if (nextMuted) {
			resetInputMeter();
			connection.value?.setSpeaking(false);
		}
		connection.value?.setMuted(nextMuted);
	} catch (error) {
		clearPendingLocalMute();
		console.error('[Calls] Microphone unavailable', error);
		if (media.value === controller) await alert({ type: 'error', text: i18n.ts._calls.mediaFailed });
	} finally {
		muteBusy.value = false;
	}
}

async function requestSpeaker(): Promise<void> {
	if (!canSpeak.value || currentRoomId.value == null || room.value?.mode !== 'stage' || myParticipant.value?.role !== 'listener') return;
	speakerRequestResult.value = null;
	await misskeyApi('calls/rooms/request-speaker', { roomId: currentRoomId.value });
	await connection.value?.refresh();
}

async function cancelSpeakerRequest(): Promise<void> {
	if (currentRoomId.value == null || myParticipant.value?.speakerRequestedAt == null) return;
	cancelingSpeakerRequest = true;
	try {
		await misskeyApi('calls/rooms/cancel-speaker-request', { roomId: currentRoomId.value });
		await connection.value?.refresh();
	} finally {
		window.setTimeout(() => { cancelingSpeakerRequest = false; });
	}
}

async function toggleVideo(source: CallsVideoSource, addScreen = false, videoId?: string): Promise<void> {
	const controller = media.value;
	if (!isSpeaker.value || joining.value || videoBusy.value || mediaState.value !== 'connected' || controller == null) return;
	const active = source === 'camera' ? localVideos.value.has('camera') : [...localVideos.value.keys()].some(id => id !== 'camera');
	if ((addScreen || !active) && !(source === 'camera' ? canPublishVideo.value : canShareScreenMedia.value)) return;
	videoBusy.value = true;
	try {
		if (!addScreen && active) await controller.stopVideo(source, videoId);
		else if (source === 'camera') await startCameraWithPreview(controller);
		else await controller.startVideo(source, undefined, devices.videoQuality.value[source]);
		await devices.loadDevices();
	} catch (error) {
		console.error(`[Calls] ${source} start/stop failed`, error);
		if (controller !== media.value) return;
		if (source === 'screen' && error instanceof DOMException && error.name === 'NotAllowedError') return;
		const failure = error instanceof DOMException ? normalizeCallsMediaError(error) : 'negotiation-failed';
		const text = failure === 'permission-denied' ? i18n.ts._calls.videoPermissionDenied
			: failure === 'device-not-found' ? i18n.ts._calls.cameraNotFound
			: i18n.ts._calls.videoFailed;
		await alert({ type: 'error', text });
	} finally {
		if (media.value === controller) videoBusy.value = false;
	}
}

async function startCameraWithPreview(controller: CallsMediaController): Promise<void> {
	const stream = await captureCallsCamera(devices.selectedCamera.value || undefined, devices.videoQuality.value.camera);
	let published = false;
	try {
		const { default: PreviewDialog } = await import('@/components/MkCallsCameraPreviewDialog.vue');
		if (media.value !== controller) return;
		const confirmed = await new Promise<boolean>(resolve => {
			const { dispose } = popup(PreviewDialog, { stream }, { done: resolve, closed() { dispose(); resolve(false); } });
			cancelCameraPreview = () => { stream.getTracks().forEach(track => track.stop()); dispose(); resolve(false); };
		});
		if (!confirmed || media.value !== controller) return;
		await controller.startVideo('camera', devices.selectedCamera.value || undefined, devices.videoQuality.value.camera, stream);
		published = true;
	} finally {
		cancelCameraPreview = null;
		if (!published) stream.getTracks().forEach(track => track.stop());
	}
}

function getAudioSettings() {
	return devices.getAudioSettings(inputLevel.value, inputTransmitting.value && !muted.value);
}

async function openDeviceMenu(kind: 'microphone' | 'camera', event: MouseEvent): Promise<void> {
	if (joining.value || videoBusy.value || !isSpeaker.value || !(kind === 'camera' ? canPublishVideo.value : canSpeak.value)) return;
	await devices.loadDevices();
	await openCallsDeviceMenu({
		kind, event,
		devices: kind === 'microphone' ? devices.microphones.value : devices.cameras.value,
		selectedDeviceId: kind === 'microphone' ? devices.selectedMicrophone.value : devices.selectedCamera.value,
		getCameraQuality: () => devices.videoQuality.value.camera,
		canAct: () => !joining.value && !videoBusy.value && isSpeaker.value,
		onSelect: deviceId => kind === 'microphone' ? devices.switchMicrophone(deviceId) : devices.switchCamera(deviceId),
		onSetVideoQuality: devices.setVideoQuality,
		onOpenAudioSettings: () => openAudioSettings(),
	});
}

function openScreenSettings(event: MouseEvent): void {
	if (joining.value || videoBusy.value || !canShareScreenMedia.value) return;
	openCallsScreenSettingsMenu({
		event,
		getQuality: () => devices.videoQuality.value.screen,
		localVideos: localVideos.value,
		onSetVideoQuality: devices.setVideoQuality,
		onAddScreen: () => toggleVideo('screen', true),
		onStopScreen: id => toggleVideo('screen', false, id),
	});
}

async function openAudioSettings(initialPage: 'general' | 'statistics' = 'general'): Promise<void> {
	await openCallsAudioSettingsDialog({
		initialPage,
		getInfo: () => media.value?.getConnectionInfo() ?? Promise.resolve(null),
		getSettings: getAudioSettings,
		setDevice: devices.setDevice,
		refreshDevices: devices.refreshDevices,
		setInputVolume: devices.setInputVolume,
		setOutputVolume: devices.setOutputVolume,
		setAutoGainControl: devices.setAutoGainControl,
		setNoiseSuppression: devices.setNoiseSuppression,
		setInputSensitivity: devices.setInputSensitivity,
	});
}

async function resumeAudio(): Promise<void> {
	await audioOutput?.play();
	needsAudioResume.value = false;
	if (media.value != null) await announceMediaReady(media.value, sessionGeneration);
}

async function announceMediaReady(controller: CallsMediaController, generation: number): Promise<void> {
	const identity = controller.connectionIdentity;
	await audioPlayback;
	if (generation !== sessionGeneration || media.value !== controller || !mediaReady.value || needsAudioResume.value || identity == null) return;
	if (controller.connectionIdentity?.generation !== identity.generation) return;
	connection.value?.ready(identity.connectionId, identity.generation);
}

watch(participants, current => {
	const own = current.find(participant => participant.userId === $i?.id);
	if (own != null) sessionParticipant.value = own;
	applyParticipantVolumes();
});

watch(isActive, (active, _, onCleanup) => {
	if (!active) return;
	const onBeforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
	window.addEventListener('beforeunload', onBeforeUnload);
	onCleanup(() => window.removeEventListener('beforeunload', onBeforeUnload));
}, { flush: 'sync' });

watch(() => isActive.value ? myParticipant.value?.joinedAt ?? null : null, (joinedAt, _, onCleanup) => {
	if (joinedAt == null) { elapsedTime.value = null; return; }
	const startedAt = new Date(joinedAt).getTime();
	const update = () => {
		const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
		const hours = Math.floor(seconds / 3600);
		const minutes = Math.floor(seconds / 60) % 60;
		elapsedTime.value = [...(hours > 0 ? [hours] : []), minutes, seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
	};
	update();
	const timer = window.setInterval(update, 1000);
	onCleanup(() => window.clearInterval(timer));
}, { immediate: true });

watch(videos, current => {
	for (const stream of callsScreenWindows.keys()) {
		if (!current.some(video => video.stream === stream)) clearCallsScreenWindow(stream);
	}
});

watch(() => participants.value.map(participant => participant.userId), (current, previous) => {
	if (!sessionSoundActive || joining.value || !isActive.value || !previous.includes($i?.id ?? '')) return;
	if (current.some(id => id !== $i?.id && !previous.includes(id))) playMisskeySfx('callsParticipantJoin');
	if (previous.some(id => id !== $i?.id && !current.includes(id))) playMisskeySfx('callsParticipantLeave');
});

watch(muted, value => {
	if (sessionSoundActive && !joining.value && isActive.value) playMisskeySfx(value ? 'callsMute' : 'callsUnmute');
}, { flush: 'sync' });

watch(() => participants.value.filter(participant => participant.role !== 'listener').map(participant => participant.id).join(','), () => {
	scheduleMediaReconcile();
});

watch(() => myParticipant.value?.isMuted, value => {
	if (value == null) return;
	if (pendingLocalMute != null) {
		if (value === pendingLocalMute) clearPendingLocalMute();
		return;
	}
	if (muted.value === value) return;
	muted.value = value;
	if (value) {
		resetInputMeter();
		connection.value?.setSpeaking(false);
	}
	const controller = media.value;
	void controller?.setMuted(value).catch(error => {
		console.error('[Calls] Microphone unavailable', error);
		if (!value && media.value === controller) {
			muted.value = true;
			trackPendingLocalMute(true);
			connection.value?.setMuted(true);
		}
	});
});

watch(() => myParticipant.value?.role, (role, previousRole) => {
	if (role == null || previousRole == null || role === previousRole) return;
	media.value?.setRole(role);
	if (previousRole === 'listener' && (role === 'speaker' || role === 'host') && room.value?.state === 'open') {
		muted.value = true;
		resetInputMeter();
		void media.value?.setMuted(true);
	}
});

watch(() => myParticipant.value?.speakerRequestedAt, (requestedAt, previousRequestedAt) => {
	if (!cancelingSpeakerRequest && previousRequestedAt != null && requestedAt == null && myParticipant.value?.role === 'listener') {
		speakerRequestResult.value = 'rejected';
		window.setTimeout(() => { speakerRequestResult.value = null; }, 5000);
	}
});

watch(() => room.value?.state, state => {
	if (state === 'ended' || state === 'cancelled') {
		if (connection.value?.endReason.value === 'host-timeout') toast(i18n.ts._calls.hostLeftRoomEnded);
		reconnect.dismiss();
		void clearSession();
	}
});

window.addEventListener('pagehide', (event: PageTransitionEvent) => {
	if (event.persisted) return;
	const identity = media.value?.connectionIdentity;
	if (currentRoomId.value != null && room.value?.state === 'open' && identity != null) {
		reconnect.saveOnPageHide(currentRoomId.value, room.value.title, identity);
	}
});

window.setInterval(() => {
	const identity = media.value?.connectionIdentity;
	if (identity != null) connection.value?.heartbeat(identity.connectionId, identity.generation);
}, 30_000);

export function useCallsSession() {
	return {
		currentRoomId, room, participants, speakingParticipantIds, connected, myParticipant,
		isActive, elapsedTime, isHost, isSpeaker, joining, replacedRoomId,
		getConnectionInfo() { return media.value?.getConnectionInfo() ?? Promise.resolve(null); },
		mediaState, mediaFailure, muted, controls,
		openDeviceMenu, openScreenSettings, openAudioSettings, getAudioSettings,
		videoQuality: devices.videoQuality,
		noiseSuppression: devices.noiseSuppression,
		inputSensitivity: devices.inputSensitivity,
		setAutoGainControl: devices.setAutoGainControl,
		setNoiseSuppression: devices.setNoiseSuppression,
		setInputSensitivity: devices.setInputSensitivity,
		setDevice: devices.setDevice,
		refreshDevices: devices.refreshDevices,
		setInputVolume: devices.setInputVolume,
		setOutputVolume: devices.setOutputVolume,
		localVideos, videos,
		screenWindows: callsScreenWindows,
		showScreenWindow: showCallsScreenWindow,
		videoBusy, canShareScreen, toggleVideo,
		selectedMicrophone: devices.selectedMicrophone,
		microphones: devices.microphones,
		screenAudioIds, getScreenVolume, setScreenVolume, needsAudioResume,
		reconnectCandidate: reconnect.candidate,
		reconnectRoomState: reconnect.roomState,
		reconnectSecondsRemaining: reconnect.secondsRemaining,
		speakerRequestResult,
		join, leave, toggleMute, requestSpeaker, cancelSpeakerRequest,
		switchMicrophone: devices.switchMicrophone,
		prepareMicrophones: devices.loadDevices,
		resumeAudio,
		getParticipantVolume: participantVolumes.get,
		setParticipantVolume: participantVolumes.set,
		resumeRecentRoom,
		dismissReconnectCandidate: reconnect.dismiss,
		refresh() { return connection.value?.refresh() ?? Promise.resolve(); },
	};
}
