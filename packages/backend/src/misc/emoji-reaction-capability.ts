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
	const maxReactionsPerAccount = typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 0
		? Math.floor(rawMax)
		: null;

	const features = Array.isArray(metadata?.features) ? metadata.features : [];
	// Fedibird は metadata.fedibird.activitypub.supported に "emoji_react" を、
	// PieFed は metadata.capabilities に "fep-c0e0" を載せる。
	const fedibirdSupported = (metadata?.fedibird as { activitypub?: { supported?: unknown } } | undefined)?.activitypub?.supported;
	const capabilities = Array.isArray(metadata?.capabilities) ? metadata.capabilities : [];
	const advertisesReactions =
		features.includes('emoji_reaction') ||
		features.includes('pleroma_emoji_reactions') ||
		features.includes('custom_emoji_reactions') ||
		features.includes('pleroma_custom_emoji_reactions') ||
		features.includes('enable_wide_emoji_reaction') ||
		(Array.isArray(fedibirdSupported) && fedibirdSupported.includes('emoji_react')) ||
		capabilities.includes('fep-c0e0');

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
