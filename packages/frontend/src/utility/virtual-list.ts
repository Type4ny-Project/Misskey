/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 各アイテムの上端位置 (リスト先頭からの距離) を求める。
 * 戻り値の長さは ids.length + 1 で、最後の要素がリスト全体の高さになる。
 * 未計測のアイテムは estimatedHeight として扱う。
 */
export function computeOffsets(ids: readonly string[], heights: ReadonlyMap<string, number>, estimatedHeight: number): number[] {
	const offsets = new Array<number>(ids.length + 1);
	offsets[0] = 0;
	for (let i = 0; i < ids.length; i++) {
		offsets[i + 1] = offsets[i] + (heights.get(ids[i]) ?? estimatedHeight);
	}
	return offsets;
}

/**
 * 下端が y より下にある最初のアイテムの index を返す。該当がなければアイテム数を返す。
 */
export function findFirstItemEndingAfter(offsets: readonly number[], y: number): number {
	const count = offsets.length - 1;
	let lo = 0;
	let hi = count;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (offsets[mid + 1] > y) {
			hi = mid;
		} else {
			lo = mid + 1;
		}
	}
	return lo;
}

/**
 * [top, bottom) の範囲に一部でも重なるアイテムの範囲を [start, end) で返す。
 */
export function computeRange(offsets: readonly number[], top: number, bottom: number): { start: number; end: number; } {
	const count = offsets.length - 1;
	if (count <= 0) return { start: 0, end: 0 };

	const start = Math.min(findFirstItemEndingAfter(offsets, top), count - 1);
	let end = start;
	while (end < count && offsets[end] < bottom) {
		end++;
	}
	return { start, end: Math.max(end, start + 1) };
}
