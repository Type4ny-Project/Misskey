/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ref, shallowRef } from 'vue';
import type { CallsAudioOutput } from '@/utility/calls-audio-output.js';
import type { CallsMediaController, CallsVideoQuality, CallsVideoSource } from '@/utility/calls-media.js';
import type { CallsNoiseSuppressionMode } from '@/utility/calls-noise-suppression.js';
import { i18n } from '@/i18n.js';
import { alert } from '@/os.js';
import { prefer } from '@/preferences.js';

export type CallsDeviceSettingsDeps = {
	getMedia: () => CallsMediaController | null;
	getAudioOutput: () => CallsAudioOutput | null;
	hasLocalCamera: () => boolean;
	isSpeaker: () => boolean;
	isJoining: () => boolean;
	isVideoBusy: () => boolean;
	setVideoBusy: (busy: boolean) => void;
	canPublishVideo: () => boolean;
	canShareScreen: () => boolean;
	onOutputVolumeChange: () => void;
};

export function createCallsDeviceSettings(deps: CallsDeviceSettingsDeps) {
	const autoGainControl = ref(prefer.s.callsAutoGainControl);
	const noiseSuppression = ref<CallsNoiseSuppressionMode>(prefer.s.callsNoiseSuppression);
	const inputSensitivity = ref(prefer.s.callsInputSensitivity);
	const inputVolume = ref(prefer.s.callsInputVolume);
	const outputVolume = ref(prefer.s.callsOutputVolume);
	const selectedMicrophone = ref(prefer.s.callsMicrophone);
	const selectedCamera = ref(prefer.s.callsCamera);
	const selectedOutputDevice = ref(prefer.s.callsOutputDevice);
	const microphones = ref<MediaDeviceInfo[]>([]);
	const cameras = ref<MediaDeviceInfo[]>([]);
	const outputDevices = shallowRef<MediaDeviceInfo[]>([]);
	const audioSettingsBusy = ref(false);
	const videoQuality = ref<Record<CallsVideoSource, CallsVideoQuality>>({
		camera: { height: 720, frameRate: 30 },
		screen: { height: 1080, frameRate: 30 },
	});
	const supportsOutputDevice = typeof HTMLMediaElement.prototype.setSinkId === 'function';

	async function withSettingsLock(label: string, errorText: string, fn: () => Promise<void>, blocked = false): Promise<void> {
		if (audioSettingsBusy.value || blocked) return;
		audioSettingsBusy.value = true;
		try {
			await fn();
		} catch (error) {
			console.error(`[Calls] ${label} failed`, error);
			await alert({ type: 'error', text: errorText });
		} finally {
			audioSettingsBusy.value = false;
		}
	}

	function applySyncSetting(label: string, errorText: string, fn: () => void): void {
		try {
			fn();
		} catch (error) {
			console.error(`[Calls] ${label} failed`, error);
			void alert({ type: 'error', text: errorText });
		}
	}

	async function loadDevices(): Promise<void> {
		if (navigator.mediaDevices?.enumerateDevices == null) return;
		const devices = await navigator.mediaDevices.enumerateDevices();
		microphones.value = devices.filter(device => device.kind === 'audioinput');
		cameras.value = devices.filter(device => device.kind === 'videoinput');
		outputDevices.value = devices.filter(device => device.kind === 'audiooutput');
		for (const [available, selected] of [[microphones.value, selectedMicrophone], [cameras.value, selectedCamera], [outputDevices.value, selectedOutputDevice]] as const) {
			if (available.some(device => device.deviceId !== '') && !available.some(device => device.deviceId === selected.value)) selected.value = '';
		}
	}

	async function switchMicrophone(deviceId: string): Promise<void> {
		if (deps.isSpeaker() && deps.getMedia() != null) await deps.getMedia()!.switchMicrophone(deviceId || undefined);
		selectedMicrophone.value = deviceId;
		prefer.commit('callsMicrophone', deviceId);
	}

	async function switchCamera(deviceId: string): Promise<void> {
		const controller = deps.getMedia();
		if (controller == null) {
			selectedCamera.value = deviceId;
			prefer.commit('callsCamera', deviceId);
			return;
		}
		deps.setVideoBusy(true);
		try {
			await controller.switchCamera(deviceId, videoQuality.value.camera);
			selectedCamera.value = deviceId;
			prefer.commit('callsCamera', deviceId);
		} finally {
			if (deps.getMedia() === controller) deps.setVideoBusy(false);
		}
	}

	function refreshDevices(): Promise<void> {
		return withSettingsLock('Device discovery', i18n.ts._calls.mediaFailed, async () => {
			await loadDevices();
			const stream = await navigator.mediaDevices.getUserMedia({ audio: microphones.value.length > 0, video: cameras.value.length > 0 });
			stream.getTracks().forEach(track => track.stop());
			await loadDevices();
		});
	}

	function setDevice(kind: 'microphone' | 'camera' | 'output', deviceId: string): Promise<void> {
		return withSettingsLock('Device change', i18n.ts._calls.mediaFailed, async () => {
			if (kind === 'microphone') {
				await switchMicrophone(deviceId);
			} else if (kind === 'camera') {
				if (deps.hasLocalCamera()) await deps.getMedia()?.switchCamera(deviceId || undefined, videoQuality.value.camera);
				selectedCamera.value = deviceId;
				prefer.commit('callsCamera', deviceId);
			} else {
				if (!supportsOutputDevice) throw new Error('Audio output selection is unavailable');
				await deps.getAudioOutput()?.setSinkId(deviceId);
				selectedOutputDevice.value = deviceId;
				prefer.commit('callsOutputDevice', deviceId);
			}
		}, deps.isJoining() || deps.isVideoBusy());
	}

	function setInputVolume(volume: number): void {
		applySyncSetting('Input volume change', i18n.ts._calls.mediaFailed, () => {
			deps.getMedia()?.setInputVolume(volume);
			inputVolume.value = volume;
			prefer.commit('callsInputVolume', volume);
		});
	}

	function setOutputVolume(volume: number): void {
		outputVolume.value = volume;
		prefer.commit('callsOutputVolume', volume);
		deps.onOutputVolumeChange();
	}

	function setAutoGainControl(enabled: boolean): Promise<void> {
		return withSettingsLock('Automatic gain control change', i18n.ts._calls.mediaFailed, async () => {
			await deps.getMedia()?.setAutoGainControl(enabled);
			autoGainControl.value = enabled;
			prefer.commit('callsAutoGainControl', enabled);
		});
	}

	function setNoiseSuppression(mode: CallsNoiseSuppressionMode): Promise<void> {
		return withSettingsLock('Noise suppression change', i18n.ts.somethingHappened, async () => {
			await deps.getMedia()?.setNoiseSuppression(mode);
			noiseSuppression.value = mode;
			prefer.commit('callsNoiseSuppression', mode);
		});
	}

	function setInputSensitivity(threshold: number): void {
		applySyncSetting('Input sensitivity change', i18n.ts.somethingHappened, () => {
			deps.getMedia()?.setInputSensitivity(threshold);
			inputSensitivity.value = threshold;
			prefer.commit('callsInputSensitivity', threshold);
		});
	}

	async function setVideoQuality(source: CallsVideoSource, quality: CallsVideoQuality): Promise<void> {
		if (deps.isJoining() || deps.isVideoBusy() || !(source === 'camera' ? deps.canPublishVideo() : deps.canShareScreen())) return;
		deps.setVideoBusy(true);
		try {
			await deps.getMedia()?.setVideoQuality(source, quality);
			videoQuality.value[source] = quality;
		} catch (error) {
			console.error(`[Calls] ${source} quality change failed`, error);
			await alert({ type: 'error', text: i18n.ts._calls.videoFailed });
		} finally {
			deps.setVideoBusy(false);
		}
	}

	async function applyToController(controller: CallsMediaController): Promise<void> {
		await controller.setAutoGainControl(autoGainControl.value);
		await controller.setNoiseSuppression(noiseSuppression.value);
		controller.setInputSensitivity(inputSensitivity.value);
		controller.setInputVolume(inputVolume.value);
	}

	function getAudioSettings(inputLevel: number, transmitting: boolean) {
		return {
			autoGainControl: autoGainControl.value,
			noiseSuppression: noiseSuppression.value,
			inputSensitivity: inputSensitivity.value,
			inputLevel,
			transmitting,
			busy: audioSettingsBusy.value || deps.isVideoBusy() || deps.isJoining(),
			microphones: microphones.value,
			cameras: cameras.value,
			outputDevices: outputDevices.value,
			microphoneId: selectedMicrophone.value,
			cameraId: selectedCamera.value,
			outputDeviceId: selectedOutputDevice.value,
			inputVolume: inputVolume.value,
			outputVolume: outputVolume.value,
			supportsOutputDevice,
		};
	}

	return {
		autoGainControl, noiseSuppression, inputSensitivity, inputVolume, outputVolume,
		selectedMicrophone, selectedCamera, selectedOutputDevice,
		microphones, cameras, outputDevices, videoQuality, supportsOutputDevice,
		loadDevices, refreshDevices, switchMicrophone, switchCamera, setDevice,
		setInputVolume, setOutputVolume, setAutoGainControl, setNoiseSuppression, setInputSensitivity, setVideoQuality,
		applyToController, getAudioSettings,
	};
}
