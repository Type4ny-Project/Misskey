/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MiInstance } from '@/models/Instance.js';

/**
 * 絵文字リアクションに未対応だと分かっているソフトウェア。
 * 相手が対応を広告している場合はそちらを優先し、広告が無い場合に限って非対応として扱う。
 * ソフトウェア名での判定は広告が普及するまでの移行期のブリッジ。
 */
export const EMOJI_REACTION_UNSUPPORTED_SOFTWARE: ReadonlySet<string> = new Set([
	'mastodon',
	'hometown',
]);

export type EmojiReactionCapability = {
	supported: boolean;
	/** 相手が広告した1投稿あたりのリアクション上限。不明なら null */
	maxPerAccount: number | null;
};

type InstanceCapabilityInfo = Pick<MiInstance, 'softwareName' | 'maxReactionsPerAccount' | 'supportsEmojiReactions'>;
type MaybeCachedInstanceCapabilityInfo = Pick<MiInstance, 'infoUpdatedAt'> & Partial<Pick<MiInstance, 'maxReactionsPerAccount' | 'supportsEmojiReactions'>>;

/**
 * 新しいフィールドが追加される前に Redis の federatedInstance キャッシュへ保存された
 * 旧形式のインスタンス情報かどうか。プロパティ自体が無い場合は undefined になる。
 */
export function isLegacyInstanceCache(instance: MaybeCachedInstanceCapabilityInfo | null | undefined): boolean {
	if (instance == null) return false;
	return instance.maxReactionsPerAccount === undefined || instance.supportsEmojiReactions === undefined;
}

export function needsInstanceMetadataRefresh(instance: MaybeCachedInstanceCapabilityInfo | null | undefined): boolean {
	if (instance == null) return false;
	return instance.infoUpdatedAt == null || isLegacyInstanceCache(instance);
}

/**
 * NodeInfo の metadata から絵文字リアクションの対応状況と上限を読み取る。
 * 広告が無い場合は null (未確認) とし、既知の非対応判定は読み取り時に行う。
 */
export function parseNodeInfoEmojiReactionCapability(metadata: {
	maxReactionsPerAccount?: unknown;
	features?: unknown;
	fedibird?: { activitypub?: { supported?: unknown } } | unknown;
	capabilities?: unknown;
} | null | undefined): Pick<MiInstance, 'maxReactionsPerAccount' | 'supportsEmojiReactions'> {
	const rawMax = metadata?.maxReactionsPerAccount;
	let maxReactionsPerAccount = typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 0
		? Math.floor(rawMax)
		: null;

	const features = Array.isArray(metadata?.features) ? metadata.features : [];
	// Fedibird は metadata.fedibird.activitypub.supported に "emoji_react" を、
	// PieFed は metadata.capabilities に "fep-c0e0" を載せる。
	const fedibirdSupported = (metadata?.fedibird as { activitypub?: { supported?: unknown } } | undefined)?.activitypub?.supported;
	const capabilities = Array.isArray(metadata?.capabilities) ? metadata.capabilities : [];
	const advertisesPleromaReactions =
		features.includes('pleroma_emoji_reactions') ||
		features.includes('custom_emoji_reactions') ||
		features.includes('pleroma_custom_emoji_reactions');
	const advertisesReactions =
		features.includes('emoji_reaction') ||
		advertisesPleromaReactions ||
		features.includes('enable_wide_emoji_reaction') ||
		(Array.isArray(fedibirdSupported) && fedibirdSupported.includes('emoji_react')) ||
		capabilities.includes('fep-c0e0');

	// Pleroma/Akkoma は上限を広告しないが複数リアクション可能。mkkey と同じく 3 として扱う。
	if (maxReactionsPerAccount == null && advertisesPleromaReactions) {
		maxReactionsPerAccount = 3;
	}

	const supportsEmojiReactions = maxReactionsPerAccount != null
		? maxReactionsPerAccount > 0
		: (advertisesReactions ? true : null);

	return { maxReactionsPerAccount, supportsEmojiReactions };
}

/**
 * Mastodon 互換の /api/v1/instance から絵文字リアクションの対応と上限を読み取る。
 * configuration.emoji_reactions.max_reactions_per_account や fedibird_capabilities は
 * Mastodon 本体の仕様ではなく Fedibird / kmyblue / Hollo などが返す独自拡張。
 */
export function parseMastodonInstanceEmojiReactionCapability(instance: {
	configuration?: {
		emoji_reactions?: { max_reactions_per_account?: unknown; max_reactions?: unknown };
		reactions?: { max_reactions?: unknown };
	};
	fedibird_capabilities?: unknown;
} | null | undefined): Pick<MiInstance, 'maxReactionsPerAccount' | 'supportsEmojiReactions'> {
	const rawPerAccount = instance?.configuration?.emoji_reactions?.max_reactions_per_account;
	const rawReactions = instance?.configuration?.reactions?.max_reactions;
	const raw = typeof rawPerAccount === 'number' && Number.isFinite(rawPerAccount) && rawPerAccount >= 0
		? rawPerAccount
		: (typeof rawReactions === 'number' && Number.isFinite(rawReactions) && rawReactions >= 0 ? rawReactions : null);
	const maxReactionsPerAccount = raw != null ? Math.floor(raw) : null;

	const capabilities = Array.isArray(instance?.fedibird_capabilities) ? instance.fedibird_capabilities : [];
	const advertisesReactions = capabilities.includes('emoji_reaction') ||
		instance?.configuration?.emoji_reactions != null;

	const supportsEmojiReactions = maxReactionsPerAccount != null
		? maxReactionsPerAccount > 0
		: (advertisesReactions ? true : null);

	return { maxReactionsPerAccount, supportsEmojiReactions };
}

/**
 * インスタンスが絵文字リアクションを解釈できるかを返す。
 * 未確認の相手は許可 (true) として扱う。
 */
export function getEmojiReactionCapability(instance: InstanceCapabilityInfo | null | undefined): EmojiReactionCapability {
	if (instance == null) {
		return { supported: true, maxPerAccount: null };
	}

	// 上限が広告されていない相手は単一リアクション扱い (mkkey と同じ)。
	const maxPerAccount = instance.maxReactionsPerAccount != null && instance.maxReactionsPerAccount > 0
		? instance.maxReactionsPerAccount
		: 1;

	const supported = instance.supportsEmojiReactions
		?? !(instance.softwareName != null && EMOJI_REACTION_UNSUPPORTED_SOFTWARE.has(instance.softwareName.toLowerCase()));

	return { supported, maxPerAccount: supported ? maxPerAccount : null };
}

/**
 * 実効上限 = min(ユーザーの上限, 広告された上限...)。
 * ユーザーの上限がサーバーの広告値より小さい場合はユーザーの上限を尊重する。
 */
export function getEffectiveReactionLimit(userLimit: number, serverLimits: (number | null | undefined)[]): number {
	let limit = userLimit;
	for (const serverLimit of serverLimits) {
		if (serverLimit != null && serverLimit > 0) {
			limit = Math.min(limit, serverLimit);
		}
	}
	return limit;
}
