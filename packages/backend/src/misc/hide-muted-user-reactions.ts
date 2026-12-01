/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export type ReactionCountMap = Record<string, number>;

/**
 * ミュートした本人向けに、事前照会した「引くリアクション」をノート ID ごとに持つ。
 * queried に無いノートは、ペアキャッシュが件数を覆っているときだけキャッシュから引く。
 */
export type MutedReactionExclusion = {
	mutedUserIds: ReadonlySet<string>;
	queried: ReadonlyMap<string, readonly string[]>;
};

/** リアクション件数の合計がペア数以下なら、全反応者がペアキャッシュに入っている。 */
export function reactionPairsCoverCounts(reactions: Readonly<ReactionCountMap>, pairCount: number): boolean {
	let total = 0;
	for (const count of Object.values(reactions)) {
		if (count > 0) total += count;
	}
	return total <= pairCount;
}

/**
 * `userId/reaction` のペアから、ミュート相手の表示用リアクションを取り出す。
 * 閲覧者自身のペアは引かない。同じペアがバッファ結合で重複しても一度だけ数える。
 */
export function hiddenReactionsFromPairs(
	pairs: readonly string[],
	mutedUserIds: ReadonlySet<string>,
	viewerId: string | null,
	convertReaction: (reaction: string) => string,
): string[] {
	const seen = new Set<string>();
	const hidden: string[] = [];

	for (const pair of pairs) {
		if (seen.has(pair)) continue;
		seen.add(pair);

		const separator = pair.indexOf('/');
		if (separator <= 0) continue;

		const userId = pair.slice(0, separator);
		if (viewerId != null && userId === viewerId) continue;
		if (!mutedUserIds.has(userId)) continue;

		hidden.push(convertReaction(pair.slice(separator + 1)));
	}

	return hidden;
}

/** ミュート相手のリアクションを件数から引く。0 になった絵文字は出さない。入力は壊さない。 */
export function subtractUserReactions(reactions: Readonly<ReactionCountMap>, hiddenReactions: readonly string[]): ReactionCountMap {
	if (hiddenReactions.length === 0) return { ...reactions };

	const next: ReactionCountMap = { ...reactions };
	for (const reaction of hiddenReactions) {
		const count = next[reaction];
		if (count == null || count <= 0) continue;
		if (count <= 1) {
			delete next[reaction];
		} else {
			next[reaction] = count - 1;
		}
	}
	return next;
}

/** 購読中の投稿ストリームで、ミュート相手の reacted / unreacted を閲覧者に渡さない。 */
export function shouldHideMutedUserReactionEvent(input: {
	type: string;
	reactorUserId: string | null | undefined;
	viewerUserId: string | null | undefined;
	mutedUserIds: ReadonlySet<string>;
}): boolean {
	if (input.type !== 'reacted' && input.type !== 'unreacted') return false;
	if (input.viewerUserId == null || input.reactorUserId == null) return false;
	if (input.reactorUserId === input.viewerUserId) return false;
	return input.mutedUserIds.has(input.reactorUserId);
}
