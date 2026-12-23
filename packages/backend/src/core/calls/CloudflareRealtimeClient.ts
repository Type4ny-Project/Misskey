/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import {
	CLOUDFLARE_REALTIME_API_BASE_URL,
	cloudflareRealtimeEndpoints,
	mapCloudflareRealtimeError,
	type CloudflareRealtimeNewSessionResponse,
	type CloudflareRealtimeProviderError,
	type CloudflareRealtimeSessionDescription,
	type CloudflareRealtimeSessionStateResponse,
	type CloudflareRealtimeTrack,
	type CloudflareRealtimeTracksResponse,
} from './CloudflareRealtimeProviderContract.js';
import { CallsTelemetryService } from './CallsTelemetryService.js';

export class CloudflareRealtimeClientError extends Error {
	constructor(public readonly detail: CloudflareRealtimeProviderError, public readonly operation?: string) {
		super(`Cloudflare Realtime ${operation ?? 'request'} failed (${detail.kind}, HTTP ${detail.status})`);
	}
}

export class CloudflareRealtimeNotConfiguredError extends Error {}

@Injectable()
export class CloudflareRealtimeClient {
	private static readonly timeoutMs = 10_000;

	constructor(
		@Inject(DI.config)
		private config: Config,
		private telemetry: CallsTelemetryService,
	) {}

	public async createSession(sessionDescription?: CloudflareRealtimeSessionDescription): Promise<CloudflareRealtimeNewSessionResponse> {
		return this.request('create-session', 'POST', cloudflareRealtimeEndpoints.createSession, sessionDescription == null ? undefined : { sessionDescription });
	}

	public async getSession(sessionId: string): Promise<CloudflareRealtimeSessionStateResponse> {
		return this.request('get-session', 'GET', this.path(cloudflareRealtimeEndpoints.getSession, sessionId));
	}

	public async addTracks(sessionId: string, tracks: CloudflareRealtimeTrack[], sessionDescription?: CloudflareRealtimeSessionDescription): Promise<CloudflareRealtimeTracksResponse> {
		return this.request('add-tracks', 'POST', this.path(cloudflareRealtimeEndpoints.addTracks, sessionId), { tracks, sessionDescription });
	}

	public async updateTracks(sessionId: string, tracks: CloudflareRealtimeTrack[], sessionDescription?: CloudflareRealtimeSessionDescription): Promise<CloudflareRealtimeTracksResponse> {
		return this.request('update-tracks', 'PUT', this.path(cloudflareRealtimeEndpoints.updateTracks, sessionId), { tracks, sessionDescription });
	}

	public async closeTracks(sessionId: string, tracks: Array<Pick<CloudflareRealtimeTrack, 'mid'>>, force = false, sessionDescription?: CloudflareRealtimeSessionDescription): Promise<CloudflareRealtimeTracksResponse> {
		const response = await this.request<CloudflareRealtimeTracksResponse>('close-tracks', 'PUT', this.path(cloudflareRealtimeEndpoints.closeTracks, sessionId), { tracks, force, sessionDescription });
		const failed = response.tracks?.find(track => track.errorCode != null);
		if (failed != null) {
			const detail = mapCloudflareRealtimeError(200, failed);
			this.telemetry.providerOperation({ operation: 'close-tracks', status: 200, durationMs: 0, outcome: 'failure', category: detail.kind, retryable: detail.retryable, providerCode: detail.providerCode });
			throw new CloudflareRealtimeClientError(detail, 'close-tracks');
		}
		return response;
	}

	public async renegotiate(sessionId: string, sessionDescription: CloudflareRealtimeSessionDescription): Promise<CloudflareRealtimeTracksResponse> {
		return this.request('renegotiate', 'PUT', this.path(cloudflareRealtimeEndpoints.renegotiateSession, sessionId), { sessionDescription });
	}

	private path(template: string, sessionId: string): string {
		return template.replace('{sessionId}', encodeURIComponent(sessionId));
	}

	private async request<T>(operation: string, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
		const provider = this.config.cloudflareRealtime;
		if (provider == null || (!provider.enabled && operation !== 'close-tracks')) throw new CloudflareRealtimeNotConfiguredError();
		const url = `${CLOUDFLARE_REALTIME_API_BASE_URL}${path.replace('{appId}', encodeURIComponent(provider.appId))}`;
		let response: Response;
		const startedAt = performance.now();
		try {
			const hasBody = body != null && method !== 'GET';
			response = await fetch(url, {
				method,
				headers: {
					Authorization: `Bearer ${provider.appSecret}`,
					...(hasBody ? { 'Content-Type': 'application/json' } : {}),
				},
				body: hasBody ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(CloudflareRealtimeClient.timeoutMs),
			});
		} catch (error) {
			this.telemetry.providerOperation({ operation, status: 0, durationMs: performance.now() - startedAt, outcome: 'failure', category: 'provider-unavailable', retryable: true });
			throw new CloudflareRealtimeClientError({
				kind: 'provider-unavailable',
				status: 0,
				providerDescription: error instanceof Error ? error.name : 'network error',
				retryable: true,
			}, operation);
		}

		const responseBody = await this.readJson(response);
		// A gone or unknown session has no remaining tracks to close.
		if (operation === 'close-tracks' && (response.status === 404 || response.status === 410)) {
			this.telemetry.providerOperation({ operation, status: response.status, durationMs: performance.now() - startedAt, outcome: 'success' });
			return {} as T;
		}
		if (!response.ok || responseBody.errorCode != null) {
			const detail = mapCloudflareRealtimeError(response.status, responseBody);
			this.telemetry.providerOperation({ operation, status: response.status, durationMs: performance.now() - startedAt, outcome: 'failure', category: detail.kind, retryable: detail.retryable, providerCode: detail.providerCode });
			throw new CloudflareRealtimeClientError(detail, operation);
		}
		this.telemetry.providerOperation({ operation, status: response.status, durationMs: performance.now() - startedAt, outcome: 'success' });
		return responseBody as T;
	}

	private async readJson(response: Response): Promise<CloudflareRealtimeTracksResponse> {
		try {
			return await response.json() as CloudflareRealtimeTracksResponse;
		} catch {
			if (!response.ok) return {};
			throw new CloudflareRealtimeClientError({ kind: 'provider-error', status: response.status, retryable: false });
		}
	}
}
