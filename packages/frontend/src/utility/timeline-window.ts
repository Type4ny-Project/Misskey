/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 30件 x 10ページ程度を目安に、表示範囲の周囲だけを保持する
const MAX_ITEMS = 300;
// 表示範囲から十分に離れるまでは切り離さない (2ページ分)
const KEEP_ABOVE = 60;
const KEEP_BELOW = 60;
// 先頭付近に近づいたら、切り離した新しい側の履歴を先読みする
// 素早い上方向スクロールでも1ページ分の余裕を持てるよう、1ページ相当の30件を基準にする
const PREFETCH_THRESHOLD = 30;

/**
 * ウィンドウ上限を超えたとき、表示範囲から十分に離れた新しい側を何件切り離せるか返す。
 * visibleStartIndex は描画範囲 (オーバースキャンを含む) の先頭 index。
 */
export function getNewerTrimCount(itemCount: number, visibleStartIndex: number): number {
	const excess = itemCount - MAX_ITEMS;
	if (excess <= 0) return 0;
	const removable = Math.min(Math.max(visibleStartIndex, 0), itemCount) - KEEP_ABOVE;
	if (removable <= 0) return 0;
	return Math.min(excess, removable);
}

/**
 * ウィンドウ上限を超えたとき、表示範囲から十分に離れた古い側を何件切り離せるか返す。
 * visibleEndIndex は描画範囲 (オーバースキャンを含む) の末尾の次の index。
 */
export function getOlderTrimCount(itemCount: number, visibleEndIndex: number): number {
	const excess = itemCount - MAX_ITEMS;
	if (excess <= 0) return 0;
	const itemsBelow = itemCount - Math.min(Math.max(visibleEndIndex, 0), itemCount);
	const removable = itemsBelow - KEEP_BELOW;
	if (removable <= 0) return 0;
	return Math.min(excess, removable);
}

export function shouldPrefetchNewerHistory(visibleStartIndex: number, hasNewerHistory: boolean): boolean {
	return hasNewerHistory && visibleStartIndex <= PREFETCH_THRESHOLD;
}
