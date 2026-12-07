/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MenuItem } from '@/types/menu.js';
import type { CallsConnectionInfo } from '@/utility/calls-connection-info.js';
import type { CallsVideoQuality, CallsVideoSource } from '@/utility/calls-media.js';
import type { CallsNoiseSuppressionMode } from '@/utility/calls-noise-suppression.js';
import { i18n } from '@/i18n.js';
import { alert, popup, popupMenu } from '@/os.js';

export function buildCallsVideoQualityMenu(
	source: CallsVideoSource,
	getQuality: () => CallsVideoQuality,
	setQuality: (source: CallsVideoSource, next: CallsVideoQuality) => Promise<void>,
): MenuItem[] {
	const quality = getQuality();
	const resolutionLabel = (height: CallsVideoQuality['height']) => height === 'source'
		? i18n.ts._calls.videoSourceQuality
		: i18n.tsx._calls.videoResolutionValue({ height });
	return [
		{
			type: 'parent',
			text: `${i18n.ts._calls.videoResolution} · ${resolutionLabel(quality.height)}`,
			children: ([480, 720, 1080, 1440, 2160, 'source'] as const).map(height => ({
				type: 'radioOption',
				text: resolutionLabel(height),
				active: quality.height === height,
				action: () => setQuality(source, { ...getQuality(), height }),
			})),
		},
		{
			type: 'parent',
			text: `${i18n.ts._calls.videoFrameRate} · ${i18n.tsx._calls.videoFrameRateValue({ fps: quality.frameRate })}`,
			children: ([15, 30, 60, 90, 120, 144] as const).map(frameRate => ({
				type: 'radioOption',
				text: i18n.tsx._calls.videoFrameRateValue({ fps: frameRate }),
				active: quality.frameRate === frameRate,
				action: () => setQuality(source, { ...getQuality(), frameRate }),
			})),
		},
	];
}

export async function openCallsDeviceMenu(options: {
	kind: 'microphone' | 'camera';
	event: MouseEvent;
	devices: MediaDeviceInfo[];
	selectedDeviceId: string;
	getCameraQuality: () => CallsVideoQuality;
	canAct: () => boolean;
	onSelect: (deviceId: string) => Promise<void>;
	onSetVideoQuality: (source: CallsVideoSource, next: CallsVideoQuality) => Promise<void>;
	onOpenAudioSettings: () => Promise<void>;
}): Promise<void> {
	const { kind, event, devices, selectedDeviceId, getCameraQuality, canAct, onSelect, onSetVideoQuality, onOpenAudioSettings } = options;
	const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
	popupMenu([
		{ type: 'label', text: kind === 'microphone' ? i18n.ts._calls.selectMicrophone : i18n.ts._calls.selectCamera },
		...devices.map(device => ({
			type: 'radioOption' as const,
			text: device.label || (kind === 'microphone' ? i18n.ts._calls.microphone : i18n.ts._calls.camera),
			active: device.deviceId === selectedDeviceId,
			async action() {
				if (!canAct()) return;
				try {
					await onSelect(device.deviceId);
				} catch (error) {
					console.error(`[Calls] ${kind} device switch failed`, error);
					await alert({ type: 'error', text: kind === 'camera' ? i18n.ts._calls.videoFailed : i18n.ts._calls.mediaFailed });
				}
			},
		})),
		...(kind === 'camera'
			? [null, ...buildCallsVideoQualityMenu('camera', getCameraQuality, onSetVideoQuality)]
			: [null, { text: i18n.ts._calls.audioSettings, icon: 'ti ti-adjustments', action: () => onOpenAudioSettings() }]),
	], target);
}

export function openCallsScreenSettingsMenu(options: {
	event: MouseEvent;
	getQuality: () => CallsVideoQuality;
	localVideos: Map<string, MediaStream>;
	onSetVideoQuality: (source: CallsVideoSource, next: CallsVideoQuality) => Promise<void>;
	onAddScreen: () => Promise<void>;
	onStopScreen: (id: string) => Promise<void>;
}): void {
	const { event, getQuality, localVideos, onSetVideoQuality, onAddScreen, onStopScreen } = options;
	popupMenu([
		...buildCallsVideoQualityMenu('screen', getQuality, onSetVideoQuality),
		{ type: 'divider' },
		{ text: i18n.ts._calls.addScreenSharing, icon: 'ti ti-plus', action: onAddScreen },
		...[...localVideos].filter(([id]) => id !== 'camera').map(([id, stream], index) => ({
			text: `${i18n.ts._calls.stopScreenSharing} · ${stream.getVideoTracks()[0]?.label || index + 1}`,
			icon: 'ti ti-screen-share-off',
			action: () => onStopScreen(id),
		})),
	], event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined);
}

export async function openCallsAudioSettingsDialog(options: {
	initialPage: 'general' | 'statistics';
	getInfo: () => Promise<CallsConnectionInfo | null>;
	getSettings: () => {
		autoGainControl: boolean; noiseSuppression: CallsNoiseSuppressionMode; inputSensitivity: number; inputLevel: number;
		transmitting: boolean; busy: boolean; microphones: MediaDeviceInfo[]; cameras: MediaDeviceInfo[]; outputDevices: MediaDeviceInfo[];
		microphoneId: string; cameraId: string; outputDeviceId: string; inputVolume: number; outputVolume: number; supportsOutputDevice: boolean;
	};
	setDevice: (kind: 'microphone' | 'camera' | 'output', deviceId: string) => Promise<void>;
	refreshDevices: () => Promise<void>;
	setInputVolume: (volume: number) => void;
	setOutputVolume: (volume: number) => void;
	setAutoGainControl: (enabled: boolean) => Promise<void>;
	setNoiseSuppression: (mode: CallsNoiseSuppressionMode) => Promise<void>;
	setInputSensitivity: (threshold: number) => void;
}): Promise<void> {
	const { default: MkCallsSettings } = await import('@/components/MkCallsSettings.vue');
	const { dispose } = popup(MkCallsSettings, options, { closed: () => dispose() });
}
