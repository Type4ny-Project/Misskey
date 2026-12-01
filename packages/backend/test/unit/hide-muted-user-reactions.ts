/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import {
	hiddenReactionsFromPairs,
	reactionPairsCoverCounts,
	shouldHideMutedUserReactionEvent,
	subtractUserReactions,
} from '@/misc/hide-muted-user-reactions.js';

const identity = (reaction: string): string => reaction;

describe('hide muted user reactions', () => {
	test('ミュート相手だけの絵文字は件数から消える', () => {
		const hidden = hiddenReactionsFromPairs(
			['muted/👍', 'other/❤️'],
			new Set(['muted']),
			'viewer',
			identity,
		);

		expect(subtractUserReactions({ '👍': 1, '❤️': 1 }, hidden)).toEqual({ '❤️': 1 });
	});

	test('同じ絵文字を他の人も付けていれば、ミュート相手の分だけ引く', () => {
		const hidden = hiddenReactionsFromPairs(
			['muted/👍', 'other/👍'],
			new Set(['muted']),
			'viewer',
			identity,
		);

		expect(subtractUserReactions({ '👍': 2 }, hidden)).toEqual({ '👍': 1 });
	});

	test('自分のリアクションはミュート集合に入っていても隠さない', () => {
		const hidden = hiddenReactionsFromPairs(
			['viewer/👍', 'muted/❤️'],
			new Set(['viewer', 'muted']),
			'viewer',
			identity,
		);

		expect(hidden).toEqual(['❤️']);
		expect(subtractUserReactions({ '👍': 1, '❤️': 1 }, hidden)).toEqual({ '👍': 1 });
	});

	test('ペアがバッファ結合で重複しても二重に引かない', () => {
		const hidden = hiddenReactionsFromPairs(
			['muted/👍', 'muted/👍'],
			new Set(['muted']),
			'viewer',
			identity,
		);

		expect(hidden).toEqual(['👍']);
		expect(subtractUserReactions({ '👍': 2 }, hidden)).toEqual({ '👍': 1 });
	});

	test('キャッシュに無い絵文字は 0 未満にしない', () => {
		expect(subtractUserReactions({ '❤️': 1 }, ['👍', '👍'])).toEqual({ '❤️': 1 });
	});

	test('入力のリアクション件数を壊さない', () => {
		const reactions = { '👍': 1 };
		subtractUserReactions(reactions, ['👍']);
		expect(reactions).toEqual({ '👍': 1 });
	});

	test('件数以下のペア数なら全反応者をキャッシュで判別できる', () => {
		expect(reactionPairsCoverCounts({ '👍': 2, '❤️': 0 }, 2)).toBe(true);
		expect(reactionPairsCoverCounts({ '👍': 17 }, 16)).toBe(false);
	});

	test('ストリーミングではミュート相手の付け外しだけを隠す', () => {
		const mutedUserIds = new Set(['muted']);

		expect(shouldHideMutedUserReactionEvent({
			type: 'reacted',
			reactorUserId: 'muted',
			viewerUserId: 'viewer',
			mutedUserIds,
		})).toBe(true);
		expect(shouldHideMutedUserReactionEvent({
			type: 'unreacted',
			reactorUserId: 'muted',
			viewerUserId: 'viewer',
			mutedUserIds,
		})).toBe(true);
		expect(shouldHideMutedUserReactionEvent({
			type: 'reacted',
			reactorUserId: 'viewer',
			viewerUserId: 'viewer',
			mutedUserIds,
		})).toBe(false);
		expect(shouldHideMutedUserReactionEvent({
			type: 'reacted',
			reactorUserId: 'other',
			viewerUserId: 'viewer',
			mutedUserIds,
		})).toBe(false);
		expect(shouldHideMutedUserReactionEvent({
			type: 'deleted',
			reactorUserId: 'muted',
			viewerUserId: 'viewer',
			mutedUserIds,
		})).toBe(false);
		expect(shouldHideMutedUserReactionEvent({
			type: 'reacted',
			reactorUserId: 'muted',
			viewerUserId: null,
			mutedUserIds,
		})).toBe(false);
	});
});
