/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { LoggerService } from '@/core/LoggerService.js';
import type { UtilityService } from '@/core/UtilityService.js';
import type { MiMeta } from '@/models/Meta.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { loadConfig, type Config } from '@/config.js';
import { UrlPreviewService } from '@/server/web/UrlPreviewService.js';

type SummaryProxyRequest = {
	path: string;
	url: string;
};

async function createSummaryProxyServer() {
	const requests: SummaryProxyRequest[] = [];
	const server = Fastify();

	server.get<{ Querystring: { url: string } }>('/*', async (request) => {
		requests.push({
			path: request.url.split('?')[0],
			url: request.query.url,
		});

		return {
			title: 'Example',
			icon: null,
			description: null,
			thumbnail: null,
			sitename: 'example.com',
			player: { url: null, width: null, height: null, allow: [] },
			sensitive: false,
			activityPub: null,
			fediverseCreator: null,
			url: request.query.url,
		};
	});

	// 127.0.0.1 はプライベートなアドレスなので、ここに届けばクラスター内の Service にも届く
	const baseUrl = await server.listen({ port: 0, host: '127.0.0.1' });

	return { server, baseUrl, requests };
}

function createReply() {
	const reply = {
		statusCode: 200,
		code(statusCode: number) {
			reply.statusCode = statusCode;
			return reply;
		},
		header() {
			return reply;
		},
	};

	return reply;
}

describe('UrlPreviewService', () => {
	let baseConfig: Config;
	let summaryProxyServer: FastifyInstance;
	let summaryProxyBaseUrl: string;
	let summaryProxyRequests: SummaryProxyRequest[];

	beforeAll(async () => {
		vi.stubGlobal('_SUMMALY_VERSION_', 'test');
		baseConfig = loadConfig();

		const summaryProxy = await createSummaryProxyServer();
		summaryProxyServer = summaryProxy.server;
		summaryProxyBaseUrl = summaryProxy.baseUrl;
		summaryProxyRequests = summaryProxy.requests;
	});

	afterEach(() => {
		summaryProxyRequests.length = 0;
	});

	afterAll(async () => {
		await summaryProxyServer.close();
		vi.unstubAllGlobals();
	});

	function createUrlPreviewService(configProxyUrl: string | null, metaProxyUrl: string | null) {
		const config = { ...baseConfig, proxy: undefined, urlPreviewSummaryProxyUrl: configProxyUrl };
		const meta = {
			urlPreviewEnabled: true,
			urlPreviewAllowRedirect: true,
			urlPreviewTimeout: 10000,
			urlPreviewMaximumContentLength: 1024 * 1024 * 10,
			urlPreviewRequireContentLength: true,
			urlPreviewUserAgent: null,
			urlPreviewSummaryProxyUrl: metaProxyUrl,
			urlPreviewSensitiveList: [],
		} as unknown as MiMeta;
		const logger = { info: () => {}, succ: () => {}, warn: () => {} };

		return new UrlPreviewService(
			config,
			meta,
			new HttpRequestService(config),
			{ isKeyWordIncluded: () => false } as unknown as UtilityService,
			{ getLogger: () => logger } as unknown as LoggerService,
		);
	}

	async function requestPreview(urlPreviewService: UrlPreviewService, url: string) {
		const request = { query: { url, lang: 'ja-JP' } } as FastifyRequest<{ Querystring: { url: string; lang?: string; } }>;
		const reply = createReply();
		const summary = await urlPreviewService.handle(request, reply as unknown as FastifyReply);

		urlPreviewService.dispose();
		return { summary, statusCode: reply.statusCode };
	}

	test('default.yml のサマリープロキシを管理画面の値より優先する', async () => {
		const urlPreviewService = createUrlPreviewService(`${summaryProxyBaseUrl}/config`, `${summaryProxyBaseUrl}/meta`);

		const { summary, statusCode } = await requestPreview(urlPreviewService, 'https://example.com/config');

		expect(statusCode).toBe(200);
		expect(summary).toMatchObject({ title: 'Example', url: 'https://example.com/config' });
		expect(summaryProxyRequests).toEqual([{ path: '/config', url: 'https://example.com/config' }]);
	});

	test('default.yml に無ければ管理画面のサマリープロキシを使う', async () => {
		const urlPreviewService = createUrlPreviewService(null, `${summaryProxyBaseUrl}/meta`);

		const { summary, statusCode } = await requestPreview(urlPreviewService, 'https://example.com/meta');

		expect(statusCode).toBe(200);
		expect(summary).toMatchObject({ title: 'Example', url: 'https://example.com/meta' });
		expect(summaryProxyRequests).toEqual([{ path: '/meta', url: 'https://example.com/meta' }]);
	});
});
