/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { shallowRef } from 'vue';
import type { Ref } from 'vue';

// 片側あたりの上限。超えた分は表示範囲から遠い側を捨てる
export const MAX_HISTORY_ITEMS = 6000;

/** 表示範囲から切り離したノートの軽量な履歴。本文などは保持しない */
export type TimelineHistoryItem = {
	id: string;
	createdAt: string;
	_shouldInsertAd_?: boolean;
	placeholder: true;
};

/** どちらも新しい順。newer + 本体の items + older の順に連続する */
export type TimelineHistory = {
	readonly newer: Readonly<Ref<readonly TimelineHistoryItem[]>>;
	readonly older: Readonly<Ref<readonly TimelineHistoryItem[]>>;
};

type Source = { id: string; createdAt: string; _shouldInsertAd_?: boolean };

export function toHistoryItem(source: Source): TimelineHistoryItem {
	const item: TimelineHistoryItem = { id: source.id, createdAt: source.createdAt, placeholder: true };
	if (source._shouldInsertAd_) item._shouldInsertAd_ = true;
	return item;
}

export class TimelineHistoryStore implements TimelineHistory {
	public readonly newer = shallowRef<readonly TimelineHistoryItem[]>([]);
	public readonly older = shallowRef<readonly TimelineHistoryItem[]>([]);

	/** 古い側を上限で捨てた場合は true */
	public set(newer: readonly TimelineHistoryItem[], older: readonly TimelineHistoryItem[]): boolean {
		this.newer.value = newer.length > MAX_HISTORY_ITEMS ? newer.slice(-MAX_HISTORY_ITEMS) : newer;
		const olderTruncated = older.length > MAX_HISTORY_ITEMS;
		this.older.value = olderTruncated ? older.slice(0, MAX_HISTORY_ITEMS) : older;
		return olderTruncated;
	}

	/** 本体の新しい側から切り離した分を追加する */
	public addNewer(sources: readonly Source[]): void {
		this.set([...this.newer.value, ...sources.map(toHistoryItem)], this.older.value);
	}

	/** 本体の古い側から切り離した分を追加する。上限で捨てた場合は true */
	public addOlder(sources: readonly Source[]): boolean {
		return this.set(this.newer.value, [...sources.map(toHistoryItem), ...this.older.value]);
	}

	/** newestId 以下の範囲は本体側で確定したため、新しい側の履歴から消す */
	public pruneNewer(newestId: string): void {
		this.filter(this.newer, x => x.id > newestId);
	}

	/** oldestId 以上の範囲は本体側で確定したため、古い側の履歴から消す */
	public pruneOlder(oldestId: string): void {
		this.filter(this.older, x => x.id < oldestId);
	}

	public remove(id: string): void {
		this.filter(this.newer, x => x.id !== id);
		this.filter(this.older, x => x.id !== id);
	}

	public clearNewer(): void {
		this.filter(this.newer, () => false);
	}

	public clearOlder(): void {
		this.filter(this.older, () => false);
	}

	public clear(): void {
		this.clearNewer();
		this.clearOlder();
	}

	/** 再取得したノートの広告位置を切り離す前に合わせ、行の高さが変わらないようにする */
	public restoreAdFlags(items: Source[]): void {
		if (this.newer.value.length === 0 && this.older.value.length === 0) return;
		// 履歴は大きいため、再取得した側の 1 ページ分だけを引けるようにする
		const targets = new Map(items.map(x => [x.id, x]));
		for (const entries of [this.newer.value, this.older.value]) {
			for (const entry of entries) {
				const item = targets.get(entry.id);
				if (item == null) continue;
				item._shouldInsertAd_ = entry._shouldInsertAd_ === true;
				targets.delete(entry.id);
				if (targets.size === 0) return;
			}
		}
	}

	private filter(target: TimelineHistoryStore['newer'], predicate: (item: TimelineHistoryItem) => boolean): void {
		const next = target.value.filter(predicate);
		// 変化がないときは参照を変えない
		if (next.length !== target.value.length) target.value = next;
	}
}
