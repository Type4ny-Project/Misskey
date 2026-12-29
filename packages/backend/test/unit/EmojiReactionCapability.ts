/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import {
	getEffectiveReactionLimit,
	getEmojiReactionCapability,
	isLegacyInstanceCache,
	needsInstanceMetadataRefresh,
	parseMastodonInstanceEmojiReactionCapability,
	parseNodeInfoEmojiReactionCapability,
} from '@/misc/emoji-reaction-capability.js';

describe('parseNodeInfoEmojiReactionCapability', () => {
	test('reads maxReactionsPerAccount', () => {
		expect(parseNodeInfoEmojiReactionCapability({ maxReactionsPerAccount: 3 })).toEqual({
			maxReactionsPerAccount: 3,
			supportsEmojiReactions: true,
		});
	});

	test('treats 0 as unsupported', () => {
		expect(parseNodeInfoEmojiReactionCapability({ maxReactionsPerAccount: 0 })).toEqual({
			maxReactionsPerAccount: 0,
			supportsEmojiReactions: false,
		});
	});

	test('reads features when max is absent', () => {
		expect(parseNodeInfoEmojiReactionCapability({ features: ['emoji_reaction'] })).toEqual({
			maxReactionsPerAccount: null,
			supportsEmojiReactions: true,
		});
		expect(parseNodeInfoEmojiReactionCapability({ features: ['pleroma_emoji_reactions'] })).toEqual({
			maxReactionsPerAccount: 3,
			supportsEmojiReactions: true,
		});
	});

	test('reads Fedibird, PieFed and Pleroma/Akkoma conventions', () => {
		expect(parseNodeInfoEmojiReactionCapability({
			fedibird: { activitypub: { supported: ['emoji_react'] } },
		})).toEqual({ maxReactionsPerAccount: null, supportsEmojiReactions: true });
		expect(parseNodeInfoEmojiReactionCapability({
			capabilities: ['fep-1b12', 'fep-c0e0'],
		})).toEqual({ maxReactionsPerAccount: null, supportsEmojiReactions: true });
		expect(parseNodeInfoEmojiReactionCapability({
			features: ['custom_emoji_reactions'],
		})).toEqual({ maxReactionsPerAccount: 3, supportsEmojiReactions: true });
		expect(parseNodeInfoEmojiReactionCapability({
			features: ['pleroma_custom_emoji_reactions'],
		})).toEqual({ maxReactionsPerAccount: 3, supportsEmojiReactions: true });
	});

	test('returns unknown when nothing is advertised', () => {
		expect(parseNodeInfoEmojiReactionCapability({})).toEqual({
			maxReactionsPerAccount: null,
			supportsEmojiReactions: null,
		});
		expect(parseNodeInfoEmojiReactionCapability(undefined)).toEqual({
			maxReactionsPerAccount: null,
			supportsEmojiReactions: null,
		});
	});

	test('ignores invalid values', () => {
		expect(parseNodeInfoEmojiReactionCapability({ maxReactionsPerAccount: '3' })).toEqual({
			maxReactionsPerAccount: null,
			supportsEmojiReactions: null,
		});
		expect(parseNodeInfoEmojiReactionCapability({ maxReactionsPerAccount: -1 })).toEqual({
			maxReactionsPerAccount: null,
			supportsEmojiReactions: null,
		});
	});
});

describe('parseMastodonInstanceEmojiReactionCapability', () => {
	test('reads configuration.emoji_reactions.max_reactions_per_account', () => {
		expect(parseMastodonInstanceEmojiReactionCapability({
			configuration: { emoji_reactions: { max_reactions: 20, max_reactions_per_account: 3 } },
			fedibird_capabilities: ['emoji_reaction'],
		})).toEqual({ maxReactionsPerAccount: 3, supportsEmojiReactions: true });
	});

	test('falls back to configuration.reactions.max_reactions', () => {
		expect(parseMastodonInstanceEmojiReactionCapability({
			configuration: { reactions: { max_reactions: 3 } },
		})).toEqual({ maxReactionsPerAccount: 3, supportsEmojiReactions: true });
	});

	test('reads fedibird_capabilities without a limit', () => {
		expect(parseMastodonInstanceEmojiReactionCapability({
			fedibird_capabilities: ['emoji_reaction', 'enable_wide_emoji'],
		})).toEqual({ maxReactionsPerAccount: null, supportsEmojiReactions: true });
	});

	test('returns unknown when nothing is advertised', () => {
		expect(parseMastodonInstanceEmojiReactionCapability({ configuration: {} })).toEqual({
			maxReactionsPerAccount: null,
			supportsEmojiReactions: null,
		});
	});
});

describe('getEmojiReactionCapability', () => {
	test('allows unknown instances as single reaction by default', () => {
		expect(getEmojiReactionCapability(null)).toEqual({ supported: true, maxPerAccount: null });
		expect(getEmojiReactionCapability({ softwareName: null, maxReactionsPerAccount: null, supportsEmojiReactions: null })).toEqual({
			supported: true,
			maxPerAccount: 1,
		});
	});

	test('treats supported instances without an advertised limit as single reaction', () => {
		expect(getEmojiReactionCapability({ softwareName: 'fedibird', maxReactionsPerAccount: null, supportsEmojiReactions: true })).toEqual({
			supported: true,
			maxPerAccount: 1,
		});
	});

	test('treats known unsupported software as unsupported when not advertised', () => {
		expect(getEmojiReactionCapability({ softwareName: 'mastodon', maxReactionsPerAccount: null, supportsEmojiReactions: null })).toEqual({
			supported: false,
			maxPerAccount: null,
		});
	});

	test('positive advertisement overrides the hardcoded list', () => {
		expect(getEmojiReactionCapability({ softwareName: 'mastodon', maxReactionsPerAccount: 3, supportsEmojiReactions: true })).toEqual({
			supported: true,
			maxPerAccount: 3,
		});
	});

	test('returns advertised limit', () => {
		expect(getEmojiReactionCapability({ softwareName: 'cluckey', maxReactionsPerAccount: 3, supportsEmojiReactions: true })).toEqual({
			supported: true,
			maxPerAccount: 3,
		});
	});
});

describe('legacy instance cache', () => {
	test('detects cached instances without the capability fields', () => {
		const legacy = { infoUpdatedAt: new Date() } as any;
		expect(isLegacyInstanceCache(legacy)).toBe(true);
		expect(needsInstanceMetadataRefresh(legacy)).toBe(true);
	});

	test('does not treat refreshed instances as legacy', () => {
		const refreshed = { infoUpdatedAt: new Date(), maxReactionsPerAccount: null, supportsEmojiReactions: null };
		expect(isLegacyInstanceCache(refreshed)).toBe(false);
		expect(needsInstanceMetadataRefresh(refreshed)).toBe(false);
	});

	test('requests refresh when infoUpdatedAt is null', () => {
		expect(needsInstanceMetadataRefresh({ infoUpdatedAt: null, maxReactionsPerAccount: 3, supportsEmojiReactions: true })).toBe(true);
	});
});

describe('getEffectiveReactionLimit', () => {
	test('respects the smaller user limit', () => {
		expect(getEffectiveReactionLimit(2, [3, 5])).toBe(2);
	});

	test('uses the smaller server limit', () => {
		expect(getEffectiveReactionLimit(5, [3, null])).toBe(3);
		expect(getEffectiveReactionLimit(5, [null, 2])).toBe(2);
	});

	test('ignores unknown and non-positive limits', () => {
		expect(getEffectiveReactionLimit(3, [null, undefined, 0, -1])).toBe(3);
	});
});
