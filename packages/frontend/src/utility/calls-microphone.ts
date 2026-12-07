/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createCallsNoiseSuppression } from './calls-noise-suppression.js';
import type { CallsNoiseSuppression, CallsNoiseSuppressionMode } from './calls-noise-suppression.js';

export type CallsMicrophoneHandle = {
	rawTrack: MediaStreamTrack;
	outputTrack: MediaStreamTrack;
	processing: CallsNoiseSuppression | null;
};

type CallsMicrophoneCallbacks = {
	onTrackChanged?: (track: MediaStreamTrack | null) => void;
	onNoiseSuppressionChanged?: (mode: CallsNoiseSuppressionMode) => void;
	onInputLevel?: (level: number, transmitting: boolean) => void;
	onDeviceLost?: () => void;
};

export class CallsMicrophoneManager {
	public deviceId: string | undefined;
	public noiseSuppression: CallsNoiseSuppressionMode = 'rnnoise';
	public autoGainControl = true;
	public inputVolume = 100;
	public inputSensitivity = -100;
	public muted = false;

	private current: CallsMicrophoneHandle | null = null;
	private cancelPending: (() => void) | null = null;
	private silence: { context: AudioContext; source: ConstantSourceNode; track: MediaStreamTrack } | null = null;

	constructor(private callbacks: CallsMicrophoneCallbacks = {}) {}

	public get handle(): CallsMicrophoneHandle | null {
		return this.current;
	}

	public get outputTrack(): MediaStreamTrack | null {
		return this.current?.outputTrack ?? null;
	}

	public get isLive(): boolean {
		return this.current != null
			&& this.current.rawTrack.readyState === 'live'
			&& this.current.outputTrack.readyState === 'live';
	}

	public cancelAcquisition(): void {
		const cancel = this.cancelPending;
		this.cancelPending = null;
		cancel?.();
	}

	public setMutedLocally(muted: boolean): void {
		this.muted = muted;
		if (muted) {
			// Release the physical microphone while muted so OS mic indicators turn off and battery is preserved.
			this.stop();
		} else if (this.current != null) {
			this.current.rawTrack.enabled = true;
			this.current.outputTrack.enabled = true;
			this.current.processing?.setMuted(false);
		}
	}

	public acquireSilenceTrack(): MediaStreamTrack | null {
		if (this.silence != null && this.silence.track.readyState === 'live') return this.silence.track;
		this.releaseSilenceTrack();
		if (typeof AudioContext !== 'function') return null;
		try {
			const context = new AudioContext();
			if (typeof context.createMediaStreamDestination !== 'function' || typeof context.createConstantSource !== 'function') {
				void context.close().catch(() => undefined);
				return null;
			}
			const source = context.createConstantSource();
			source.offset.value = 0;
			const destination = context.createMediaStreamDestination();
			source.connect(destination);
			source.start();
			void context.resume().catch(() => undefined);
			const track = destination.stream.getAudioTracks()[0];
			if (track == null) {
				source.stop();
				void context.close().catch(() => undefined);
				return null;
			}
			this.silence = { context, source, track };
			return track;
		} catch {
			return null;
		}
	}

	public releaseSilenceTrack(): void {
		if (this.silence == null) return;
		const { context, source, track } = this.silence;
		this.silence = null;
		try { source.stop(); } catch { /* already stopped */ }
		source.disconnect();
		track.stop();
		void context.close().catch(() => undefined);
	}

	public async acquire(deviceId: string | undefined, shouldAbort: () => boolean): Promise<CallsMicrophoneHandle> {
		const audio: MediaTrackConstraints = {
			deviceId: deviceId == null ? undefined : { exact: deviceId },
			channelCount: { ideal: 1 },
			echoCancellation: { ideal: true },
			// Apply browser suppression only in WebRTC mode; echo cancellation stays enabled.
			noiseSuppression: this.noiseSuppression === 'webrtc',
			autoGainControl: this.autoGainControl,
		};
		const stream = await this.requestStream(audio, deviceId);
		const rawTrack = stream.getAudioTracks()[0];
		if (rawTrack == null) throw new DOMException('No audio track', 'NotFoundError');
		if (this.muted || shouldAbort()) {
			rawTrack.stop();
			throw new DOMException('Microphone acquisition cancelled', 'AbortError');
		}
		rawTrack.enabled = !this.muted;

		const abort = new AbortController();
		const cancelProcessing = () => {
			rawTrack.stop();
			abort.abort();
		};
		this.cancelPending = cancelProcessing;
		let processing: CallsNoiseSuppression | null = null;
		try {
			processing = await createCallsNoiseSuppression(
				stream,
				error => {
					if (this.current?.rawTrack !== rawTrack && this.cancelPending !== cancelProcessing) return;
					console.warn('[Calls] Noise suppression failed', error);
					this.noiseSuppression = 'none';
					this.callbacks.onNoiseSuppressionChanged?.('none');
				},
				abort.signal,
				{
					rnnoise: this.noiseSuppression === 'rnnoise',
					inputSensitivity: this.inputSensitivity,
					inputVolume: this.inputVolume,
					onLevel: (level, transmitting) => {
						if (this.current?.rawTrack === rawTrack) {
							this.callbacks.onInputLevel?.(this.muted ? -100 : level, transmitting && !this.muted);
						}
					},
				},
			);
			abort.signal.throwIfAborted();
			await rawTrack.applyConstraints({ noiseSuppression: this.noiseSuppression === 'webrtc', autoGainControl: this.autoGainControl });
			await processing.setEnabled(this.noiseSuppression === 'rnnoise');
			processing.setInputSensitivity(this.inputSensitivity);
			processing.setInputVolume(this.inputVolume);
		} catch (error) {
			processing?.close();
			processing = null;
			if (abort.signal.aborted) throw new DOMException('Microphone acquisition cancelled', 'AbortError');
			if (this.inputSensitivity > -100 || this.inputVolume !== 100) {
				rawTrack.stop();
				throw error;
			}
			console.warn('[Calls] Noise suppression unavailable; using unprocessed microphone', error);
			this.noiseSuppression = 'none';
			this.callbacks.onNoiseSuppressionChanged?.('none');
		} finally {
			if (this.cancelPending === cancelProcessing) this.cancelPending = null;
		}
		return { rawTrack, outputTrack: processing?.track ?? rawTrack, processing };
	}

	public activate(handle: CallsMicrophoneHandle): void {
		this.current = handle;
		handle.rawTrack.enabled = !this.muted;
		handle.outputTrack.enabled = !this.muted;
		handle.processing?.setMuted(this.muted);
		this.callbacks.onTrackChanged?.(handle.outputTrack);
		handle.rawTrack.addEventListener('ended', () => {
			if (this.current === handle) this.callbacks.onDeviceLost?.();
		});
	}

	public async restore(handle: CallsMicrophoneHandle | null): Promise<void> {
		this.current = handle;
		if (handle != null) {
			await handle.processing?.setEnabled(this.noiseSuppression === 'rnnoise');
		}
		this.callbacks.onTrackChanged?.(handle?.outputTrack ?? null);
	}

	public disposeHandle(handle: CallsMicrophoneHandle | null): void {
		handle?.processing?.close();
		handle?.rawTrack.stop();
	}

	public stop(): void {
		this.cancelAcquisition();
		this.disposeHandle(this.current);
		this.current = null;
		this.callbacks.onTrackChanged?.(null);
		this.callbacks.onInputLevel?.(-100, false);
	}

	public async setNoiseSuppression(mode: CallsNoiseSuppressionMode): Promise<void> {
		if (this.current == null) {
			this.noiseSuppression = mode;
			return;
		}
		if (this.noiseSuppression === mode) return;
		if (mode === 'rnnoise' && this.current.processing == null) throw new Error('RNNoise is unavailable');
		const previous = this.noiseSuppression;
		await this.current.rawTrack.applyConstraints({ noiseSuppression: mode === 'webrtc', autoGainControl: this.autoGainControl });
		try {
			await this.current.processing?.setEnabled(mode === 'rnnoise');
			this.noiseSuppression = mode;
		} catch (error) {
			await this.current.rawTrack.applyConstraints({ noiseSuppression: previous === 'webrtc', autoGainControl: this.autoGainControl });
			throw error;
		}
	}

	public async setAutoGainControl(enabled: boolean): Promise<void> {
		if (this.current != null) {
			await this.current.rawTrack.applyConstraints({ autoGainControl: enabled, noiseSuppression: this.noiseSuppression === 'webrtc' });
		}
		this.autoGainControl = enabled;
	}

	public setInputVolume(volume: number): void {
		if (volume !== 100 && this.current != null && this.current.processing == null) throw new Error('Audio processing is unavailable');
		this.inputVolume = volume;
		this.current?.processing?.setInputVolume(volume);
	}

	public setInputSensitivity(threshold: number): void {
		if (threshold > -100 && this.current != null && this.current.processing == null) throw new Error('Audio processing is unavailable');
		this.inputSensitivity = threshold;
		this.current?.processing?.setInputSensitivity(threshold);
	}

	private requestStream(audio: MediaTrackConstraints, deviceId?: string): Promise<MediaStream> {
		let pending = true;
		const request = navigator.mediaDevices.getUserMedia({ audio }).catch(error => {
			if (pending && deviceId != null && error instanceof DOMException && error.name === 'OverconstrainedError' && (!('constraint' in error) || error.constraint === 'deviceId')) {
				return navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: undefined } });
			}
			throw error;
		});
		return new Promise<MediaStream>((resolve, reject) => {
			const finish = () => {
				pending = false;
				window.clearTimeout(timeout);
				if (this.cancelPending === cancel) this.cancelPending = null;
			};
			const cancel = () => {
				finish();
				reject(new DOMException('Microphone acquisition cancelled', 'AbortError'));
			};
			const timeout = window.setTimeout(() => {
				finish();
				reject(new DOMException('Microphone permission is still pending', 'TimeoutError'));
			}, 30_000);
			this.cancelPending = cancel;
			void request.then(
				value => {
					if (!pending) {
						value.getTracks().forEach(track => track.stop());
					} else {
						finish();
						resolve(value);
					}
				},
				error => {
					if (pending) {
						finish();
						reject(error);
					}
				},
			);
		});
	}
}
