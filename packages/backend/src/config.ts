/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { type FastifyServerOptions } from 'fastify';
import type * as Sentry from '@sentry/node';
import type * as SentryVue from '@sentry/vue';
import type { RedisOptions as IoRedisRedisOptions } from 'ioredis';
import type { RedisOptions as BullMqRedisOptions } from 'bullmq';
import type { AccessLogConfiguration, LogFormat, LogLevelSetting } from './logging/types.js';

type RedisOptionsRequiredFields = {
	host: string;
	port: number;
	family?: number;
	pass: string;
	db?: number;
	prefix?: string;
};
type RedisOptionsSource = Partial<IoRedisRedisOptions & BullMqRedisOptions> & RedisOptionsRequiredFields;
type RedisOptionsResolved = IoRedisRedisOptions & BullMqRedisOptions & RedisOptionsRequiredFields;

type SentryBackendConfig = {
	options: Partial<Sentry.NodeOptions>;
	enableNodeProfiling: boolean;
	disabledIntegrations?: string[];
};

/**
 * 設定ファイルの型
 */
type Source = {
	url?: string;
	port?: number;
	socket?: string;
	trustProxy?: FastifyServerOptions['trustProxy'];
	chmodSocket?: string;
	enableIpRateLimit?: boolean;
	guestTimelinePagesPerMinute?: number;
	disableHsts?: boolean;
	db: {
		host: string;
		port: number;
		db?: string;
		user?: string;
		pass?: string;
		disableCache?: boolean;
		extra?: { [x: string]: string };
	};
	dbReplications?: boolean;
	dbSlaves?: {
		host: string;
		port: number;
		db: string;
		user: string;
		pass: string;
	}[];
	redis: RedisOptionsSource;
	redisForPubsub?: RedisOptionsSource;
	redisForJobQueue?: RedisOptionsSource;
	redisForTimelines?: RedisOptionsSource;
	redisForReactions?: RedisOptionsSource;
	fulltextSearch?: {
		provider?: FulltextSearchProvider;
	};
	meilisearch?: {
		host: string;
		port: string;
		apiKey: string;
		ssl?: boolean;
		index: string;
		scope?: 'local' | 'global' | string[];
	};
	sentryForBackend?: SentryBackendConfig;
	sentryForFrontend?: {
		options: Partial<SentryVue.BrowserOptions> & { dsn: string };
		vueIntegration?: SentryVue.VueIntegrationOptions | null;
		browserTracingIntegration?: Parameters<typeof SentryVue.browserTracingIntegration>[0] | null;
		replayIntegration?: Parameters<typeof SentryVue.replayIntegration>[0] | null;
	};

	adminUserName?: string;
	adminPassword?: string;
	rootUserName?: string;
	rootPassword?: string;

	objectStorage?: {
		useObjectStorage: boolean;
		objectStorageBaseUrl: string;
		objectStorageBucket: string;
		objectStoragePrefix: string;
		objectStorageEndpoint: string;
		objectStorageRegion: string;
		objectStoragePort?: number;
		objectStorageAccessKey: string;
		objectStorageSecretKey: string;
		objectStorageUseSSL?: boolean;
		objectStorageUseProxy?: boolean;
		objectStorageSetPublicRead?: boolean;
		objectStorageS3ForcePathStyle?: boolean;
	};

	publishTarballInsteadOfProvideRepositoryUrl?: boolean;

	setupPassword?: string;

	proxy?: string;
	proxySmtp?: string;
	proxyBypassHosts?: string[];

	allowedPrivateNetworks?: string[];

	maxFileSize?: number;
	remoteLinkTempDir?: string;

	clusterLimit?: number;
	threadPoolSize?: number;

	id: string;

	outgoingAddress?: string;
	outgoingAddressFamily?: 'ipv4' | 'ipv6' | 'dual';

	deliverJobConcurrency?: number;
	inboxJobConcurrency?: number;
	relationshipJobConcurrency?: number;
	deliverJobPerSec?: number;
	inboxJobPerSec?: number;
	relationshipJobPerSec?: number;
	deliverJobMaxAttempts?: number;
	inboxJobMaxAttempts?: number;

	mediaProxy?: string;
	urlPreviewSummaryProxyUrl?: string;
	videoThumbnailGenerator?: string;
	cloudflareRealtime?: {
		enabled?: boolean;
		appId: string;
		appSecret: string;
		maxSessionsPerApplication?: number;
		maxPublishedTracksPerApplication?: number;
		disabledApplicationIds?: string[];
		turn?: {
			tokenId: string;
			apiToken: string;
			ttl?: number;
		};
	};

	perChannelMaxNoteCacheCount?: number;
	perUserNotificationsMaxCount?: number;
	deactivateAntennaThreshold?: number;
	maxLocalUsers?: number;
	pidFile: string;

	logging?: {
		format?: LogFormat;
		level?: LogLevelSetting;
		domains?: Record<string, LogLevelSetting> | null;
		access?: AccessLogConfiguration;
		sql?: {
			disableQueryTruncation?: boolean,
			enableQueryParamLogging?: boolean,
		}
	}
};

export type Config = {
	url: string;
	port: number;
	socket: string | undefined;
	trustProxy: NonNullable<FastifyServerOptions['trustProxy']>;
	chmodSocket: string | undefined;
	enableIpRateLimit: boolean;
	guestTimelinePagesPerMinute: number;
	disableHsts: boolean | undefined;
	db: {
		host: string;
		port: number;
		db: string;
		user: string;
		pass: string;
		disableCache?: boolean;
		extra?: { [x: string]: string };
	};
	dbReplications: boolean | undefined;
	dbSlaves: {
		host: string;
		port: number;
		db: string;
		user: string;
		pass: string;
	}[] | undefined;
	fulltextSearch?: {
		provider?: FulltextSearchProvider;
	};
	meilisearch: {
		host: string;
		port: string;
		apiKey: string;
		ssl?: boolean;
		index: string;
		scope?: 'local' | 'global' | string[];
	} | undefined;
	proxy: string | undefined;
	proxySmtp: string | undefined;
	proxyBypassHosts: string[] | undefined;
	allowedPrivateNetworks: string[] | undefined;
	maxFileSize: number;
	remoteLinkTempDir?: string;
	clusterLimit: number | undefined;
	threadPoolSize: number;
	id: string;
	outgoingAddress: string | undefined;
	outgoingAddressFamily: 'ipv4' | 'ipv6' | 'dual' | undefined;
	cloudflareRealtime: {
		enabled: boolean;
		appId: string;
		appSecret: string;
		maxSessionsPerApplication: number;
		maxPublishedTracksPerApplication: number;
		disabledApplicationIds: string[];
		turn?: {
			tokenId: string;
			apiToken: string;
			ttl: number;
		};
	} | undefined;
	deliverJobConcurrency: number | undefined;
	inboxJobConcurrency: number | undefined;
	relationshipJobConcurrency: number | undefined;
	deliverJobPerSec: number | undefined;
	inboxJobPerSec: number | undefined;
	relationshipJobPerSec: number | undefined;
	deliverJobMaxAttempts: number | undefined;
	inboxJobMaxAttempts: number | undefined;
	logging?: {
		format?: LogFormat;
		level?: LogLevelSetting;
		domains?: Record<string, LogLevelSetting> | null;
		access?: AccessLogConfiguration;
		sql?: {
			disableQueryTruncation?: boolean,
			enableQueryParamLogging?: boolean,
		}
	}

	version: string;
	publishTarballInsteadOfProvideRepositoryUrl: boolean;
	setupPassword: string | undefined;
	host: string;
	hostname: string;
	scheme: string;
	wsScheme: string;
	apiUrl: string;
	wsUrl: string;
	authUrl: string;
	driveUrl: string;
	userAgent: string;
	frontendManifestExists: boolean;
	frontendEmbedManifestExists: boolean;
	rootDir: string;
	mediaProxy: string;
	externalMediaProxyEnabled: boolean;
	urlPreviewSummaryProxyUrl: string | null;
	videoThumbnailGenerator: string | null;
	redis: RedisOptionsResolved;
	redisForPubsub: RedisOptionsResolved;
	redisForJobQueue: RedisOptionsResolved;
	redisForTimelines: RedisOptionsResolved;
	redisForReactions: RedisOptionsResolved;
	sentryForBackend: SentryBackendConfig | undefined;
	sentryForFrontend: {
		options: Partial<SentryVue.BrowserOptions> & { dsn: string };
		vueIntegration?: SentryVue.VueIntegrationOptions | null;
		browserTracingIntegration?: Parameters<typeof SentryVue.browserTracingIntegration>[0] | null;
		replayIntegration?: Parameters<typeof SentryVue.replayIntegration>[0] | null;
	} | undefined;
	perChannelMaxNoteCacheCount: number;
	perUserNotificationsMaxCount: number;
	deactivateAntennaThreshold: number;
	maxLocalUsers: number;
	adminUserName: string | undefined;
	adminPassword: string | undefined;
	rootUserName: string | undefined;
	rootPassword: string | undefined;
	objectStorage?: {
		useObjectStorage?: boolean;
		objectStorageBaseUrl?: string;
		objectStorageBucket?: string;
		objectStoragePrefix?: string;
		objectStorageEndpoint?: string;
		objectStorageRegion?: string;
		objectStoragePort?: number;
		objectStorageAccessKey?: string;
		objectStorageSecretKey?: string;
		objectStorageUseSSL?: boolean;
		objectStorageUseProxy?: boolean;
		objectStorageSetPublicRead?: boolean;
		objectStorageS3ForcePathStyle?: boolean;
	};
	pidFile: string;
};

export type FulltextSearchProvider = 'sqlLike' | 'sqlPgroonga' | 'meilisearch';

const _filename = fileURLToPath(import.meta.url);
const _dirname = dirname(_filename);

/** Path of repository root directory */
let rootDir = _dirname;
// 見つかるまで上に遡る
while (!fs.existsSync(resolve(rootDir, 'packages'))) {
	const parentDir = dirname(rootDir);
	if (parentDir === rootDir) {
		throw new Error('Cannot find root directory');
	}
	rootDir = parentDir;
}

/** Path of configuration directory */
const configDir = resolve(rootDir, '.config');
/** Path of built directory */
const projectBuiltDir = resolve(rootDir, 'built');

/**
 * Path of configuration file
 */
export const path = process.env.MISSKEY_CONFIG_YML
	? resolve(configDir, process.env.MISSKEY_CONFIG_YML)
	: process.env.NODE_ENV === 'test'
		? resolve(configDir, 'test.yml')
		: resolve(configDir, 'default.yml');

export function loadConfig(): Config {
	const meta = JSON.parse(fs.readFileSync(resolve(projectBuiltDir, 'meta.json'), 'utf-8'));

	const frontendManifestExists = fs.existsSync(resolve(projectBuiltDir, '_frontend_vite_/manifest.json'));
	const frontendEmbedManifestExists = fs.existsSync(resolve(projectBuiltDir, '_frontend_embed_vite_/manifest.json'));

	const config = loadYaml(fs.readFileSync(path, 'utf-8')) as Source;
	const guestTimelinePagesPerMinute = config.guestTimelinePagesPerMinute ?? 5;
	if (!Number.isSafeInteger(guestTimelinePagesPerMinute) || guestTimelinePagesPerMinute < 0) {
		throw new Error('guestTimelinePagesPerMinute must be a non-negative integer');
	}
	if (config.cloudflareRealtime != null) {
		if (config.cloudflareRealtime.appId.trim() === '' || config.cloudflareRealtime.appSecret.trim() === '') {
			throw new Error('cloudflareRealtime.appId and appSecret must both be non-empty');
		}
		if (config.cloudflareRealtime.turn != null) {
			if (config.cloudflareRealtime.turn.tokenId.trim() === '' || config.cloudflareRealtime.turn.apiToken.trim() === '') {
				throw new Error('cloudflareRealtime.turn.tokenId and apiToken must both be non-empty');
			}
			const ttl = config.cloudflareRealtime.turn.ttl ?? 3600;
			if (!Number.isSafeInteger(ttl) || ttl < 60 || ttl > 86400) {
				throw new Error('cloudflareRealtime.turn.ttl must be an integer between 60 and 86400 seconds');
			}
		}
		for (const [name, value] of Object.entries({
			maxSessionsPerApplication: config.cloudflareRealtime.maxSessionsPerApplication ?? 100,
			maxPublishedTracksPerApplication: config.cloudflareRealtime.maxPublishedTracksPerApplication ?? 64,
		})) {
			if (!Number.isSafeInteger(value) || value < 1 || value > 10_000) throw new Error(`cloudflareRealtime.${name} must be an integer between 1 and 10000`);
		}
	}

	const url = tryCreateUrl(config.url ?? process.env.MISSKEY_URL ?? '');
	const version = meta.version;
	const host = url.host;
	const hostname = url.hostname;
	const scheme = url.protocol.replace(/:$/, '');
	const wsScheme = scheme.replace('http', 'ws');

	const dbDb = config.db.db ?? process.env.DATABASE_DB ?? '';
	const dbUser = config.db.user ?? process.env.DATABASE_USER ?? '';
	const dbPass = config.db.pass ?? process.env.DATABASE_PASSWORD ?? '';

	const externalMediaProxy = config.mediaProxy ?
		config.mediaProxy.endsWith('/') ? config.mediaProxy.substring(0, config.mediaProxy.length - 1) : config.mediaProxy
		: null;
	const internalMediaProxy = `${scheme}://${host}/proxy`;
	const redis = convertRedisOptions(config.redis, host);

	return {
		version,
		publishTarballInsteadOfProvideRepositoryUrl: !!config.publishTarballInsteadOfProvideRepositoryUrl,
		setupPassword: config.setupPassword,
		url: url.origin,
		port: config.port ?? parseInt(process.env.PORT ?? '', 10),
		socket: config.socket,
		trustProxy: config.trustProxy ?? [
			'10.0.0.0/8',
			'172.16.0.0/12',
			'192.168.0.0/16',
			'127.0.0.1/32',
			'::1/128',
			'fc00::/7',
		],
		chmodSocket: config.chmodSocket,
		disableHsts: config.disableHsts,
		enableIpRateLimit: config.enableIpRateLimit ?? true,
		guestTimelinePagesPerMinute,
		host,
		hostname,
		scheme,
		wsScheme,
		wsUrl: `${wsScheme}://${host}`,
		apiUrl: `${scheme}://${host}/api`,
		authUrl: `${scheme}://${host}/auth`,
		driveUrl: `${scheme}://${host}/files`,
		db: { ...config.db, db: dbDb, user: dbUser, pass: dbPass },
		dbReplications: config.dbReplications,
		dbSlaves: config.dbSlaves,
		fulltextSearch: config.fulltextSearch,
		meilisearch: config.meilisearch,
		redis,
		redisForPubsub: config.redisForPubsub ? convertRedisOptions(config.redisForPubsub, host) : redis,
		redisForJobQueue: config.redisForJobQueue ? convertRedisOptions(config.redisForJobQueue, host) : redis,
		redisForTimelines: config.redisForTimelines ? convertRedisOptions(config.redisForTimelines, host) : redis,
		redisForReactions: config.redisForReactions ? convertRedisOptions(config.redisForReactions, host) : redis,
		sentryForBackend: config.sentryForBackend,
		sentryForFrontend: config.sentryForFrontend,
		id: config.id,
		proxy: config.proxy,
		proxySmtp: config.proxySmtp,
		proxyBypassHosts: config.proxyBypassHosts,
		allowedPrivateNetworks: config.allowedPrivateNetworks,
		maxFileSize: config.maxFileSize ?? 262144000,
		remoteLinkTempDir: config.remoteLinkTempDir,
		clusterLimit: config.clusterLimit,
		threadPoolSize: config.threadPoolSize ?? 1,
		outgoingAddress: config.outgoingAddress,
		outgoingAddressFamily: config.outgoingAddressFamily,
		cloudflareRealtime: config.cloudflareRealtime == null ? undefined : {
			enabled: config.cloudflareRealtime.enabled ?? true,
			appId: config.cloudflareRealtime.appId,
			appSecret: config.cloudflareRealtime.appSecret,
			maxSessionsPerApplication: config.cloudflareRealtime.maxSessionsPerApplication ?? 100,
			maxPublishedTracksPerApplication: config.cloudflareRealtime.maxPublishedTracksPerApplication ?? 64,
			disabledApplicationIds: config.cloudflareRealtime.disabledApplicationIds ?? [],
			turn: config.cloudflareRealtime.turn == null ? undefined : {
				tokenId: config.cloudflareRealtime.turn.tokenId,
				apiToken: config.cloudflareRealtime.turn.apiToken,
				ttl: config.cloudflareRealtime.turn.ttl ?? 3600,
			},
		},
		deliverJobConcurrency: validateJobConcurrency('deliverJobConcurrency', config.deliverJobConcurrency),
		inboxJobConcurrency: validateJobConcurrency('inboxJobConcurrency', config.inboxJobConcurrency),
		relationshipJobConcurrency: validateJobConcurrency('relationshipJobConcurrency', config.relationshipJobConcurrency),
		deliverJobPerSec: config.deliverJobPerSec,
		inboxJobPerSec: config.inboxJobPerSec,
		relationshipJobPerSec: config.relationshipJobPerSec,
		deliverJobMaxAttempts: config.deliverJobMaxAttempts,
		inboxJobMaxAttempts: config.inboxJobMaxAttempts,
		mediaProxy: externalMediaProxy ?? internalMediaProxy,
		externalMediaProxyEnabled: externalMediaProxy !== null && externalMediaProxy !== internalMediaProxy,
		urlPreviewSummaryProxyUrl: validateUrlPreviewSummaryProxyUrl(config.urlPreviewSummaryProxyUrl),
		videoThumbnailGenerator: config.videoThumbnailGenerator ?
			config.videoThumbnailGenerator.endsWith('/') ? config.videoThumbnailGenerator.substring(0, config.videoThumbnailGenerator.length - 1) : config.videoThumbnailGenerator
			: null,
		userAgent: `Misskey/${version} (${config.url})`,
		frontendManifestExists: frontendManifestExists,
		frontendEmbedManifestExists: frontendEmbedManifestExists,
		rootDir,
		perChannelMaxNoteCacheCount: config.perChannelMaxNoteCacheCount ?? 1000,
		perUserNotificationsMaxCount: config.perUserNotificationsMaxCount ?? 500,
		deactivateAntennaThreshold: config.deactivateAntennaThreshold ?? (1000 * 60 * 60 * 24 * 7),
		maxLocalUsers: config.maxLocalUsers ?? -1,
		adminUserName: config.adminUserName,
		adminPassword: config.adminPassword,
		rootUserName: config.rootUserName,
		rootPassword: config.rootPassword,
		objectStorage: config.objectStorage ?? {},
		pidFile: config.pidFile,
		logging: config.logging,
	};
}

function tryCreateUrl(url: string) {
	try {
		return new URL(url);
	} catch (_) {
		throw new Error(`url="${url}" is not a valid URL.`);
	}
}

function validateUrlPreviewSummaryProxyUrl(value: string | undefined) {
	const proxyUrl = value?.trim();
	if (proxyUrl == null || proxyUrl === '') return null;

	// 管理画面（meta）の値より優先するので、書き間違いは起動時に設定キーを明示して落とす
	const parsedUrl = URL.parse(proxyUrl);
	if (parsedUrl == null || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
		throw new Error(`urlPreviewSummaryProxyUrl=${JSON.stringify(value)} is invalid. It must be an http or https URL.`);
	}
	return proxyUrl;
}

function validateJobConcurrency(key: string, value: number | undefined) {
	if (value == null) return undefined;
	// BullMQ の Worker は 1 未満の concurrency を受け付けないため、起動時に設定キーを明示して落とす
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
		throw new Error(`${key}=${JSON.stringify(value)} is invalid. It must be a finite number greater than or equal to 1.`);
	}
	return value;
}

function convertRedisOptions(options: RedisOptionsSource, host: string): RedisOptionsResolved {
	return {
		...options,
		password: options.pass,
		prefix: options.prefix ?? host,
		family: options.family ?? 0,
		keyPrefix: `${options.prefix ?? host}:`,
		db: options.db ?? 0,
		// ioredis v6 の既定 (RESP3) ではなく、v5 と同じ RESP2 を既定にする
		protocol: options.protocol ?? 2,
	};
}
