/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ref, shallowRef, triggerRef } from 'vue';
import * as Misskey from 'misskey-js';
import type { ComputedRef, Ref, ShallowRef, UnwrapRef } from 'vue';
import { misskeyApi } from '@/utility/misskey-api.js';
import { TimelineHistoryStore, toHistoryItem } from '@/utility/timeline-history.js';
import type { TimelineHistory } from '@/utility/timeline-history.js';

export type { TimelineHistory, TimelineHistoryItem } from '@/utility/timeline-history.js';

const MAX_ITEMS = 30;
const MAX_QUEUE_ITEMS = 100;
const FIRST_FETCH_LIMIT = 15;
const SECOND_FETCH_LIMIT = 30;
// 履歴の途中へ移動するとき、対象より新しい側に含める件数 (対象を 1 ページの中央付近にする)
const HISTORY_LEAD = 14;
// sinceId の応答が境界まで届いたかを確認する件数
const HISTORY_BOUNDARY_TOLERANCE = 5;

export type MisskeyEntity = {
	id: string;
	createdAt: string;
	_shouldInsertAd_?: boolean;
};

type AbsEndpointType = {
	req: unknown;
	res: unknown;
};

type FilterByEpRes<E extends Record<string, AbsEndpointType>> = {
	[K in keyof E]: E[K]['res'] extends Array<{ id: string }> ? K : never
}[keyof E];
export type PaginatorCompatibleEndpointPaths = FilterByEpRes<Misskey.Endpoints>;
export type PaginatorCompatibleEndpoints = {
	[K in PaginatorCompatibleEndpointPaths]: Misskey.Endpoints[K];
};

export type ExtractorFunction<P extends IPaginator, T> = (item: UnwrapRef<P['items']>[number]) => T;

export type FetchNewerHistoryResult = 'ok' | 'failed' | 'stale' | 'cancelled';

function getNewestIdOf(items: readonly MisskeyEntity[]): string | null {
	let newest: string | null = null;
	for (const item of items) {
		if (newest == null || item.id > newest) newest = item.id;
	}
	return newest;
}

function compareNewestFirst(a: MisskeyEntity, b: MisskeyEntity): number {
	return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

type FetchOlderOptions = { beforeApply?: () => boolean };

export interface IPaginator<T = unknown, _T = T & MisskeyEntity> {
	/**
	 * 外部から直接操作しないでください
	 */
	items: Ref<_T[]> | ShallowRef<_T[]>;
	queuedAheadItemsCount: Ref<number>;
	fetching: Ref<boolean>;
	fetchingOlder: Ref<boolean>;
	fetchingNewer: Ref<boolean>;
	fetchingNewerHistory: Ref<boolean>;
	canFetchOlder: Ref<boolean>;
	canFetchNewer: Ref<boolean>;
	canSearch: boolean;
	error: Ref<boolean>;
	fetchOlderFailed: Ref<boolean>;
	computedParams: ComputedRef<Misskey.Endpoints[PaginatorCompatibleEndpointPaths]['req'] | null | undefined> | null;
	initialId: MisskeyEntity['id'] | null;
	initialDate: number | null;
	initialDirection: 'newer' | 'older';
	noPaging: boolean;
	searchQuery: Ref<null | string>;
	order: Ref<'newest' | 'oldest'>;
	/**
	 * 仮想スクロール向けのスライディングウィンドウで、新しい側の履歴を切り離しているかどうか
	 */
	hasNewerHistory: Ref<boolean>;

	init(): Promise<void>;
	reload(): Promise<void>;
	/**
	 * 履歴が分離した newest 順の TL で、最新 1 ページを取得して表示中の古い範囲を差し替える
	 */
	refreshNewest(options: { beforeApply: () => Promise<boolean>; signal?: AbortSignal }): Promise<'ok' | 'failed' | 'cancelled'>;
	/**
	 * beforeApply が false を返した場合は、取得結果を反映しない
	 */
	fetchOlder(options?: FetchOlderOptions): Promise<void>;
	fetchNewer(options?: { toQueue?: boolean }): Promise<void>;
	/**
	 * 切り離した新しい側の履歴を、表示中の最も新しいアイテムに隣接する形で取得する
	 */
	fetchNewerHistory(options?: { beforeApply?: () => boolean | void }): Promise<FetchNewerHistoryResult>;
	/**
	 * 切り離した範囲の軽量な履歴を保持する。仮想スクロール向けで、init() より前に呼ぶ
	 */
	enableTimelineHistory(): TimelineHistory;
	/**
	 * 履歴内の id の少し新しい側から 1 ページ取得し、表示中の範囲を一括で差し替える
	 */
	fetchHistoryAt(id: string, options: { signal: AbortSignal; beforeApply: () => boolean }): Promise<FetchNewerHistoryResult>;
	trim(trigger?: boolean): void;
	/**
	 * 新しい側から最大 count 件を切り離す。戻り値は実際に切り離した件数
	 */
	trimNewer(count: number): number;
	/**
	 * 古い側から最大 count 件を切り離す。戻り値は実際に切り離した件数
	 */
	trimOlder(count: number): number;
	unshiftItems(newItems: (_T)[]): void;
	pushItems(oldItems: (_T)[]): void;
	prepend(item: _T): void;
	enqueue(item: _T): void;
	releaseQueue(): void;
	removeItem(id: string): void;
	updateItem(id: string, updater: (item: _T) => _T): void;
}

export class Paginator<
	Endpoint extends PaginatorCompatibleEndpointPaths,
	E extends PaginatorCompatibleEndpoints[Endpoint] = PaginatorCompatibleEndpoints[Endpoint],
	T extends E['res'][number] & MisskeyEntity = E['res'][number] & MisskeyEntity,
	SRef extends boolean = false,
> implements IPaginator {
	/**
	 * 外部から直接操作しないでください
	 */
	public items: SRef extends true ? ShallowRef<T[]> : Ref<T[]>;

	public queuedAheadItemsCount = ref(0);
	public fetching = ref(true);
	public fetchingOlder = ref(false);
	public fetchingNewer = ref(false);
	public fetchingNewerHistory = ref(false);
	public canFetchOlder = ref(false);
	public canFetchNewer = ref(false);
	public canSearch = false;
	public error = ref(false);
	public fetchOlderFailed = ref(false);
	public hasNewerHistory = ref(false);
	private endpoint: Endpoint;
	private limit: number;
	private params: E['req'] | (() => E['req']);
	public computedParams: ComputedRef<E['req'] | null | undefined> | null;
	public initialId: MisskeyEntity['id'] | null = null;
	public initialDate: number | null = null;

	// 初回読み込み時、initialIdを基準にそれより新しいものを取得するか古いものを取得するか
	// newer: initialIdより新しいものを取得する
	// older: initialIdより古いものを取得する (default)
	public initialDirection: 'newer' | 'older';

	private offsetMode: boolean;
	public noPaging: boolean;
	public searchQuery = ref<null | string>('');
	private searchParamName: keyof E['req'] | 'search';
	private canFetchDetection: 'safe' | 'limit' | null = null;
	private aheadQueue: T[] = [];
	private useShallowRef: SRef;
	private generation = 0;
	// ウィンドウ外に切り離した最新側の境界 (切り離していないときは null)
	private newerWindowTargetId: string | null = null;
	private newerTrimGeneration = 0;
	private olderTrimGeneration = 0;
	private refreshNewestGeneration = 0;
	private historyAtGeneration = 0;
	private history: TimelineHistoryStore | null = null;
	// 過去を 1 ページより多く遡ったか。先頭に居続けるだけの場合は履歴を増やさないために使う
	private hasPagedBack = false;

	// 配列内の要素をどのような順序で並べるか
	// newest: 新しいものが先頭 (default)
	// oldest: 古いものが先頭
	// NOTE: このようなプロパティを用意してこっち側で並びを管理せずに、Setで持っておき参照者側が好きに並び変えるような設計の方がすっきりしそうなものの、Vueのレンダリングのたびに並び替え処理が発生することになったりしそうでパフォーマンス上の懸念がある
	public order: Ref<'newest' | 'oldest'>;

	constructor(endpoint: Endpoint, props: {
		limit?: number;
		params?: E['req'] | (() => E['req']);
		computedParams?: ComputedRef<E['req'] | null | undefined>;

		/**
		 * 検索APIのような、ページング不可なエンドポイントを利用する場合
		 * (そのようなAPIをこの関数で使うのは若干矛盾してるけど)
		 */
		noPaging?: boolean;

		offsetMode?: boolean;

		initialId?: MisskeyEntity['id'];
		initialDate?: number | null;
		initialDirection?: 'newer' | 'older';

		order?: 'newest' | 'oldest';

		// 一部のAPIはさらに遡れる場合でもパフォーマンス上の理由でlimit以下の結果を返す場合があり、その場合はsafe、それ以外はlimitにすることを推奨
		canFetchDetection?: 'safe' | 'limit';

		useShallowRef?: SRef;

		canSearch?: boolean;
		searchParamName?: keyof E['req'];
	}) {
		this.endpoint = endpoint;
		this.useShallowRef = (props.useShallowRef ?? false) as SRef;
		if (this.useShallowRef) {
			this.items = shallowRef<T[]>([]);
		} else {
			this.items = ref<T[]>([]) as Ref<T[]>;
		}

		this.limit = props.limit ?? FIRST_FETCH_LIMIT;
		this.params = props.params ?? {};
		this.computedParams = props.computedParams ?? null;
		this.order = ref(props.order ?? 'newest');
		this.initialId = props.initialId ?? null;
		this.initialDate = props.initialDate ?? null;
		this.initialDirection = props.initialDirection ?? 'older';
		this.canFetchDetection = props.canFetchDetection ?? null;
		this.noPaging = props.noPaging ?? false;
		this.offsetMode = props.offsetMode ?? false;
		this.canSearch = props.canSearch ?? false;
		this.searchParamName = props.searchParamName ?? 'search';

		this.getNewestId = this.getNewestId.bind(this);
		this.getOldestId = this.getOldestId.bind(this);
		this.init = this.init.bind(this);
		this.reload = this.reload.bind(this);
		this.refreshNewest = this.refreshNewest.bind(this);
		this.fetchOlder = this.fetchOlder.bind(this);
		this.fetchNewer = this.fetchNewer.bind(this);
		this.fetchNewerHistory = this.fetchNewerHistory.bind(this);
		this.enableTimelineHistory = this.enableTimelineHistory.bind(this);
		this.fetchHistoryAt = this.fetchHistoryAt.bind(this);
		this.trimNewer = this.trimNewer.bind(this);
		this.trimOlder = this.trimOlder.bind(this);
		this.unshiftItems = this.unshiftItems.bind(this);
		this.pushItems = this.pushItems.bind(this);
		this.prepend = this.prepend.bind(this);
		this.enqueue = this.enqueue.bind(this);
		this.releaseQueue = this.releaseQueue.bind(this);
		this.removeItem = this.removeItem.bind(this);
		this.updateItem = this.updateItem.bind(this);
	}

	private getNewestItemId(): string | null {
		return getNewestIdOf(this.items.value);
	}

	private getNewestId(): string | null | undefined {
		if (this.aheadQueue.length > 0) {
			return getNewestIdOf(this.aheadQueue);
		}
		// 新しい側の履歴を切り離しているときは、切り離す前の最新アイテムを境界として使う
		if (this.newerWindowTargetId != null) {
			return this.newerWindowTargetId;
		}
		return this.getNewestItemId() ?? undefined;
	}

	private getOldestId(): string | null | undefined {
		let oldest: string | null = null;
		for (const item of this.items.value) {
			if (oldest == null || item.id < oldest) oldest = item.id;
		}
		return oldest ?? undefined;
	}

	private getBaseParams(): E['req'] {
		return {
			...(typeof this.params === 'function' ? this.params() : this.params),
			...(this.computedParams ? this.computedParams.value : {}),
			...(this.searchQuery.value != null && this.searchQuery.value.trim() !== '' ? { [this.searchParamName]: this.searchQuery.value } : {}),
		} as E['req'];
	}

	private buildFirstFetchData(): E['req'] {
		return {
			...this.getBaseParams(),
			limit: this.limit ?? FIRST_FETCH_LIMIT,
			allowPartial: true,
			...((this.initialId == null && this.initialDate == null) && this.initialDirection === 'newer' ? {
				sinceId: '0',
			} : this.initialDirection === 'newer' ? {
				sinceId: this.initialId ?? undefined,
				sinceDate: this.initialDate ?? undefined,
			} : (this.initialId || this.initialDate) && this.initialDirection === 'older' ? {
				untilId: this.initialId ?? undefined,
				untilDate: this.initialDate ?? undefined,
			} : {}),
		};
	}

	private normalizeFirstFetchResponse(apiRes: T[]): void {
		// 逆順で返ってくるので
		if ((this.initialId || this.initialDate) && this.initialDirection === 'newer') {
			apiRes.reverse();
		}

		for (let i = 0; i < apiRes.length; i++) {
			const item = apiRes[i];
			if (i === 3) item._shouldInsertAd_ = true;
		}
	}

	private updateCanFetchOnFirstFetch(length: number): void {
		const canFetch = this.canFetchDetection === 'limit'
			? length >= FIRST_FETCH_LIMIT
			: length > 0 && !this.noPaging;
		(this.initialDirection === 'older' ? this.canFetchOlder : this.canFetchNewer).value = canFetch;
	}

	private resetFetchState(): void {
		this.fetchingOlder.value = false;
		this.fetchingNewer.value = false;
		this.fetchingNewerHistory.value = false;
		this.fetchOlderFailed.value = false;
		this.newerWindowTargetId = null;
		this.hasNewerHistory.value = false;
		this.newerTrimGeneration++;
		this.olderTrimGeneration++;
		this.history?.clear();
		this.hasPagedBack = false;
	}

	public enableTimelineHistory(): TimelineHistory {
		this.history ??= new TimelineHistoryStore();
		return this.history;
	}

	public async init(): Promise<void> {
		const generation = ++this.generation;
		this.items.value = [];
		this.aheadQueue = [];
		this.queuedAheadItemsCount.value = 0;
		this.fetching.value = true;
		this.resetFetchState();

		const apiRes = (await misskeyApi(this.endpoint, this.buildFirstFetchData()).catch(() => null)) as T[] | null;
		if (generation !== this.generation) return;

		if (apiRes == null) {
			this.error.value = true;
			this.fetching.value = false;
			return;
		}

		this.normalizeFirstFetchResponse(apiRes);

		this.pushItems(apiRes);
		this.updateCanFetchOnFirstFetch(apiRes.length);

		this.error.value = false;
		this.fetching.value = false;
	}

	public async refreshNewest(options: { beforeApply: () => Promise<boolean>; signal?: AbortSignal }): Promise<'ok' | 'failed' | 'cancelled'> {
		// 履歴を切り離していない通常のリストや初回取得中は対象外
		if (this.fetching.value || this.newerWindowTargetId == null || options.signal?.aborted) return 'cancelled';

		const generation = this.generation;
		const refreshGeneration = ++this.refreshNewestGeneration;
		const initialQueueIds = new Set(this.aheadQueue.map(x => x.id));
		const apiRes = (await misskeyApi<T[]>(this.endpoint, this.buildFirstFetchData(), undefined, options.signal).catch(() => null)) as T[] | null;
		if (options.signal?.aborted || generation !== this.generation || refreshGeneration !== this.refreshNewestGeneration) return 'cancelled';
		if (apiRes == null) return 'failed';

		const shouldApply = await options.beforeApply();
		if (options.signal?.aborted || generation !== this.generation || refreshGeneration !== this.refreshNewestGeneration) return 'cancelled';
		if (shouldApply !== true) return 'cancelled';

		this.normalizeFirstFetchResponse(apiRes);

		const apiNewestId = getNewestIdOf(apiRes);
		// API の最新より古いキューは履歴の隙間を作るため接続しない。空ページでは待機中の新着だけを使う
		const liveItems = this.aheadQueue.filter(item => apiNewestId != null
			? item.id > apiNewestId
			: !initialQueueIds.has(item.id));
		const seenIds = new Set<string>();
		const merged = [...liveItems, ...apiRes].filter(item => {
			if (seenIds.has(item.id)) return false;
			seenIds.add(item.id);
			return true;
		}).sort(compareNewestFirst);
		const trimmed = merged.length > MAX_ITEMS;
		const displayed = trimmed ? merged.slice(0, MAX_ITEMS) : merged;
		if (this.order.value === 'oldest') displayed.reverse();

		// 進行中の古い取得結果を反映させないよう世代を進める
		this.generation++;
		this.resetFetchState();
		this.items.value = displayed;
		this.aheadQueue = [];
		this.queuedAheadItemsCount.value = 0;
		this.error.value = false;
		this.updateCanFetchOnFirstFetch(apiRes.length);
		if (displayed.length > 0 && (apiRes.length === 0 || trimmed)) {
			this.canFetchOlder.value = true;
		}

		return 'ok';
	}

	public reload(): Promise<void> {
		return this.init();
	}

	public async fetchOlder(options?: FetchOlderOptions): Promise<void> {
		// 履歴を辿る場合は、末端に達していて canFetchOlder が false でも取得する
		const historyCount = this.history?.older.value.length ?? 0;
		if ((!this.canFetchOlder.value && historyCount === 0) || this.fetching.value || this.fetchingOlder.value || this.items.value.length === 0) return;
		const generation = this.generation;
		const olderTrimGeneration = this.olderTrimGeneration;
		this.fetchingOlder.value = true;

		const data: E['req'] = {
			...this.getBaseParams(),
			// 履歴を辿る間は、読んだ範囲より先へ進まない
			limit: historyCount > 0 ? Math.min(historyCount, SECOND_FETCH_LIMIT) : SECOND_FETCH_LIMIT,
			...(this.offsetMode ? {
				offset: this.items.value.length,
			} : {
				untilId: this.getOldestId(),
			}),
		};

		const apiRes = (await misskeyApi<T[]>(this.endpoint, data).catch(_ => {
			return null;
		})) as T[] | null;
		if (generation !== this.generation) return;
		if (olderTrimGeneration !== this.olderTrimGeneration) {
			// 元の末尾境界が trim で切り離されたため、古い untilId の応答は適用せず再取得可能にする
			this.fetchingOlder.value = false;
			this.fetchOlderFailed.value = false;
			// 履歴がある場合は、差し替えた側が canFetchOlder を管理している
			if (this.history == null) this.canFetchOlder.value = true;
			return;
		}

		this.fetchingOlder.value = false;

		if (apiRes == null) {
			this.fetchOlderFailed.value = true;
			return;
		}

		this.fetchOlderFailed.value = false;
		if (options?.beforeApply?.() === false) return;

		for (let i = 0; i < apiRes.length; i++) {
			const item = apiRes[i];
			if (i === 10) item._shouldInsertAd_ = true;
		}
		this.history?.restoreAdFlags(apiRes);

		if (this.order.value === 'oldest') {
			this.unshiftItems(apiRes.toReversed(), false);
		} else {
			this.pushItems(apiRes);
		}

		// 返ってきた範囲は本体側を正とする。空なら残りの古い履歴は削除やミュートで無くなっている
		if (this.history != null) {
			if (apiRes.length > 0 && this.items.value.length > MAX_ITEMS) this.hasPagedBack = true;
			if (apiRes.length === 0) {
				this.history.clearOlder();
			} else if (this.history.older.value.length > 0) {
				this.history.pruneOlder(this.getOldestId()!);
			}
		}

		// 履歴を辿っただけでは末端かどうかは変わらない (ボタンの高さを保つ)
		if (historyCount > 0) return;

		if (this.canFetchDetection === 'limit') {
			if (apiRes.length < FIRST_FETCH_LIMIT) {
				this.canFetchOlder.value = false;
			} else {
				this.canFetchOlder.value = true;
			}
		} else if (this.canFetchDetection === 'safe' || this.canFetchDetection == null) {
			if (apiRes.length === 0) {
				this.canFetchOlder.value = false;
			} else {
				this.canFetchOlder.value = true;
			}
		}
	}

	public async fetchNewer(options: {
		toQueue?: boolean;
	} = {}): Promise<void> {
		const generation = this.generation;
		this.fetchingNewer.value = true;

		const data: E['req'] = {
			...this.getBaseParams(),
			limit: SECOND_FETCH_LIMIT,
			...(this.offsetMode ? {
				offset: this.items.value.length,
			} : {
				sinceId: this.getNewestId(),
			}),
		};

		const apiRes = (await misskeyApi<T[]>(this.endpoint, data).catch(_ => {
			return null;
		})) as T[] | null;
		if (generation !== this.generation) return;

		this.fetchingNewer.value = false;

		if (apiRes == null || apiRes.length === 0) {
			this.canFetchNewer.value = false;
			// 余計なre-renderを防止するためここで終了
			return;
		}

		// 新しい側の履歴を切り離しているときは、キューに繋ぐと間の履歴が欠落するため必ずキューへ入れる
		if (options.toQueue || this.newerWindowTargetId != null) {
			this.unshiftAheadItems(apiRes.toReversed());
		} else {
			if (this.order.value === 'oldest') {
				this.pushItems(apiRes);
			} else {
				this.unshiftItems(apiRes.toReversed(), false);
			}
		}

		if (this.canFetchDetection === 'limit') {
			if (apiRes.length < FIRST_FETCH_LIMIT) {
				this.canFetchNewer.value = false;
			} else {
				this.canFetchNewer.value = true;
			}
		}
		// canFetchDetectionが'safe'の場合・apiRes.length === 0 の場合は apiRes.length === 0 の場合に canFetchNewer.value = false になるが、
		// 余計な re-render を防ぐために上部で処理している。そのため、ここでは何もしない
	}

	public trim(trigger = true): void {
		if (this.items.value.length > MAX_ITEMS && !this.offsetMode && this.order.value === 'newest') {
			this.olderTrimGeneration++;
		}
		// 遡ったことがあれば、切り離す分を履歴に足して読んだ範囲の高さを保つ
		if (this.history != null && this.hasPagedBack && !this.offsetMode && !this.noPaging && this.order.value === 'newest') {
			if (this.items.value.length > MAX_ITEMS) this.addOlderHistory(this.items.value.slice(MAX_ITEMS));
		} else if (this.items.value.length >= MAX_ITEMS) {
			this.canFetchOlder.value = true;
		}
		this.items.value = this.items.value.slice(0, MAX_ITEMS);
		if (this.useShallowRef && trigger) triggerRef(this.items);
	}

	/**
	 * 仮想スクロールのウィンドウからはみ出た新しい側のアイテムを切り離す。
	 * 切り離した範囲は fetchNewerHistory() で隣接する履歴として再取得できる。
	 */
	public trimNewer(count: number): number {
		if (this.offsetMode || this.noPaging) return 0;
		if (count <= 0 || this.items.value.length <= 1) return 0;
		const removable = Math.min(count, this.items.value.length - 1);
		const newestBefore = this.getNewestItemId();
		if (newestBefore != null) {
			this.newerWindowTargetId = this.newerWindowTargetId == null || newestBefore > this.newerWindowTargetId
				? newestBefore
				: this.newerWindowTargetId;
			this.hasNewerHistory.value = true;
		}
		this.newerTrimGeneration++;
		this.hasPagedBack = true;
		if (this.order.value === 'newest') this.history?.addNewer(this.items.value.slice(0, removable));
		this.items.value = this.order.value === 'oldest'
			? this.items.value.slice(0, this.items.value.length - removable)
			: this.items.value.slice(removable);
		if (this.useShallowRef) triggerRef(this.items);
		return removable;
	}

	/**
	 * 仮想スクロールのウィンドウからはみ出た古い側のアイテムを切り離す。
	 * 切り離した範囲は fetchOlder() で隣接する履歴として再取得できる。
	 */
	public trimOlder(count: number): number {
		if (this.offsetMode || this.noPaging) return 0;
		if (count <= 0 || this.items.value.length <= 1 || this.fetchingOlder.value) return 0;
		const removable = Math.min(count, this.items.value.length - 1);
		this.hasPagedBack = true;
		const removed = this.history != null && this.order.value === 'newest' ? this.items.value.slice(-removable) : null;
		this.items.value = this.order.value === 'oldest'
			? this.items.value.slice(removable)
			: this.items.value.slice(0, this.items.value.length - removable);
		if (this.history != null && removed != null) {
			this.addOlderHistory(removed);
		} else {
			this.canFetchOlder.value = true;
		}
		if (this.useShallowRef) triggerRef(this.items);
		return removable;
	}

	/**
	 * 新しい側の履歴を、表示中の最新アイテム (items の最新) に隣接する形で取得する。
	 * items の境界を sinceId に使うため、ライブ更新の取得とは別に呼ぶ。
	 */
	public async fetchNewerHistory(options: { beforeApply?: () => boolean | void } = {}): Promise<FetchNewerHistoryResult> {
		if (this.offsetMode || this.noPaging) return 'stale';
		const targetId = this.newerWindowTargetId;
		if (targetId == null || this.fetchingNewerHistory.value) return 'stale';
		const newestItemId = this.getNewestItemId();
		if (newestItemId == null) return 'failed';

		const generation = this.generation;
		const trimGeneration = this.newerTrimGeneration;
		this.fetchingNewerHistory.value = true;
		try {
			const baseParams = this.getBaseParams();
			const data: E['req'] = {
				...baseParams,
				limit: SECOND_FETCH_LIMIT,
				sinceId: newestItemId,
			};

			const apiRes = (await misskeyApi<T[]>(this.endpoint, data).catch(_ => {
				return null;
			})) as T[] | null;
			if (generation !== this.generation || trimGeneration !== this.newerTrimGeneration) return 'stale';
			if (apiRes == null) return 'failed';

			if (apiRes.length === 0) {
				// sinceId の結果が空のときだけ、同じ条件の最新1件で既に最新まで到達済みか確認する
				const latestRes = (await misskeyApi<T[]>(this.endpoint, {
					...baseParams,
					limit: 1,
				}).catch(_ => {
					return null;
				})) as T[] | null;
				if (generation !== this.generation || trimGeneration !== this.newerTrimGeneration) return 'stale';
				if (latestRes == null) return 'failed';
				const latestId = getNewestIdOf(latestRes);
				if (latestId != null && latestId <= newestItemId) {
					this.newerWindowTargetId = null;
					this.hasNewerHistory.value = false;
					this.history?.clearNewer();
					return 'ok';
				}
				return 'failed';
			}

			// roles/notes のように sinceId でも降順が返る場合があるため、ID降順に正規化して重複を除く
			// 現在の sinceId より古い結果は履歴として先頭へ繋げない
			const seenIds = new Set<string>();
			const normalized: T[] = [];
			for (const item of apiRes) {
				if (item.id <= newestItemId || seenIds.has(item.id)) continue;
				seenIds.add(item.id);
				normalized.push(item);
			}
			normalized.sort(compareNewestFirst);
			if (normalized.length === 0) return 'failed';

			const itemIds = new Set(this.items.value.map(x => x.id));
			const queuedIds = new Set(this.aheadQueue.map(x => x.id));

			// 元の切り離し目標より新しいものはライブ側としてキューへ、それ以外は履歴として items へ分離する
			const historyAdditions: T[] = [];
			const liveAdditions: T[] = [];
			const restoredFromQueueIds = new Set<string>();
			for (const item of normalized) {
				if (item.id > targetId) {
					if (itemIds.has(item.id) || queuedIds.has(item.id)) continue;
					liveAdditions.push(item);
				} else {
					if (itemIds.has(item.id)) continue;
					// 取得済みの履歴範囲に該当するキュー内IDは履歴へ戻すためキューから除く
					if (queuedIds.has(item.id)) restoredFromQueueIds.add(item.id);
					historyAdditions.push(item);
				}
			}

			if (historyAdditions.length > 0 || liveAdditions.length > 0) {
				// items を変更する直前に呼び出し側でスクロール位置を保持できるようにする
				if (historyAdditions.length > 0 && options.beforeApply?.() === false) return 'cancelled';
				this.history?.restoreAdFlags(historyAdditions);

				if (restoredFromQueueIds.size > 0) {
					this.aheadQueue = this.aheadQueue.filter(x => !restoredFromQueueIds.has(x.id));
				}
				if (liveAdditions.length > 0) {
					this.aheadQueue = [...this.aheadQueue, ...liveAdditions].sort(compareNewestFirst).slice(0, MAX_QUEUE_ITEMS);
				}
				if (restoredFromQueueIds.size > 0 || liveAdditions.length > 0) {
					this.queuedAheadItemsCount.value = this.aheadQueue.length;
				}

				if (historyAdditions.length > 0) {
					if (this.order.value === 'oldest') {
						this.items.value.push(...historyAdditions.toReversed());
					} else {
						this.items.value.unshift(...historyAdditions);
					}
					if (this.useShallowRef) triggerRef(this.items);
				}
			}

			const newestAfter = this.getNewestItemId();
			if (newestAfter != null && newestAfter >= targetId) {
				this.newerWindowTargetId = null;
				this.hasNewerHistory.value = false;
				this.history?.clearNewer();
				return 'ok';
			}
			if (historyAdditions.length === 0) {
				// キュー重複のみ・新規ライブのみのどちらも、履歴の追加がないなら同じ判定で接続する
				this.newerWindowTargetId = null;
				this.hasNewerHistory.value = false;
				this.history?.clearNewer();
			} else if (newestAfter != null) {
				this.history?.pruneNewer(newestAfter);
			}
			return 'ok';
		} finally {
			// 再読込後は新しいフェッチが状態を所有しているため、古い世代では触らない
			if (generation === this.generation) this.fetchingNewerHistory.value = false;
		}
	}

	public async fetchHistoryAt(id: string, options: { signal: AbortSignal; beforeApply: () => boolean }): Promise<FetchNewerHistoryResult> {
		const history = this.history;
		if (options.signal.aborted) return 'cancelled';
		if (history == null || this.offsetMode || this.noPaging || this.order.value !== 'newest' || this.fetching.value) return 'stale';

		// 本体にあるものは取得し直さない
		if (this.items.value.some(x => x.id === id)) return 'stale';

		const newer = history.newer.value;
		const older = history.older.value;
		const full = [...newer, ...this.items.value.map(toHistoryItem), ...older];
		const index = full.findIndex(x => x.id === id);
		if (index === -1) return 'stale';

		// 読んだ範囲の末尾より先は求めない
		const start = Math.max(0, Math.min(index - HISTORY_LEAD, full.length - SECOND_FETCH_LIMIT));
		// 先頭は上側の境界が無いため、1 ページ下を sinceId にする
		const sinceIndex = start === 0 ? Math.min(SECOND_FETCH_LIMIT, full.length - 1) : null;
		const untilId = sinceIndex == null ? full[start - 1].id : null;
		const sinceId = sinceIndex != null ? full[sinceIndex].id : null;

		const generation = this.generation;
		const historyAtGeneration = ++this.historyAtGeneration;
		const newerTrimGeneration = this.newerTrimGeneration;
		const olderTrimGeneration = this.olderTrimGeneration;
		const newestItemId = this.getNewestItemId();
		const oldestItemId = this.getOldestId();
		// 途中のノートの削除は両端が変わらないため、件数でも確認する
		const itemCount = this.items.value.length;
		const isCurrent = () => generation === this.generation &&
			newerTrimGeneration === this.newerTrimGeneration &&
			olderTrimGeneration === this.olderTrimGeneration &&
			// 隣接ページの取得や削除で範囲が変わった場合も適用しない
			newer === history.newer.value &&
			older === history.older.value &&
			itemCount === this.items.value.length &&
			newestItemId === this.getNewestItemId() &&
			oldestItemId === this.getOldestId();

		const data: E['req'] = {
			...this.getBaseParams(),
			limit: SECOND_FETCH_LIMIT,
			...(untilId != null ? { untilId } : { sinceId }),
		};
		const apiRes = (await misskeyApi<T[]>(this.endpoint, data, undefined, options.signal).catch(() => null)) as T[] | null;
		if (options.signal.aborted || historyAtGeneration !== this.historyAtGeneration) return 'cancelled';
		if (!isCurrent()) return 'stale';
		if (apiRes == null) return 'failed';

		const seenIds = new Set<string>();
		const normalized = apiRes.filter(item => {
			if (seenIds.has(item.id)) return false;
			seenIds.add(item.id);
			return untilId != null ? item.id < untilId : item.id > sinceId!;
		}).sort(compareNewestFirst);

		// sinceId でも最新側から返る API では間が欠けるため、境界のすぐ上まで届いていることを確認する
		if (sinceIndex != null && !full.slice(Math.max(0, sinceIndex - HISTORY_BOUNDARY_TOLERANCE), sinceIndex).some(x => seenIds.has(x.id))) return 'failed';

		// 切り離し目標より新しいものは fetchNewerHistory と同じくキューへ分ける
		const targetId = this.newerWindowTargetId ?? full[0].id;
		const page = normalized.filter(x => x.id <= targetId);
		if (page.length === 0) return 'failed';
		const newestId = page[0].id;
		const oldestId = page[page.length - 1].id;
		// 1 ページに満たない sinceId の応答は、境界より上のすべて
		const reachedTop = sinceIndex != null && normalized.length < SECOND_FETCH_LIMIT;
		// 要求した位置に届かない応答を適用すると、同じ placeholder が残って再取得を繰り返す
		if (sinceIndex == null ? oldestId > id : !reachedTop && newestId < id) return 'failed';
		if (options.beforeApply() !== true) return 'cancelled';
		if (options.signal.aborted || !isCurrent()) return 'cancelled';

		const pageIds = new Set(page.map(x => x.id));
		history.restoreAdFlags(page);
		// 進行中の隣接ページ取得は差し替え後の範囲に繋がらないため無効にする
		this.newerTrimGeneration++;
		this.olderTrimGeneration++;

		const queuedIds = new Set(this.aheadQueue.map(x => x.id));
		const liveItems = normalized.filter(x => x.id > targetId && !queuedIds.has(x.id));
		this.aheadQueue = this.aheadQueue.filter(x => !pageIds.has(x.id));
		if (liveItems.length > 0) {
			this.aheadQueue = [...liveItems, ...this.aheadQueue].sort(compareNewestFirst).slice(0, MAX_QUEUE_ITEMS);
		}
		this.queuedAheadItemsCount.value = this.aheadQueue.length;

		this.newerWindowTargetId = newestId < targetId ? targetId : null;
		this.hasNewerHistory.value = this.newerWindowTargetId != null;
		// 要求した境界と応答の間に無いノートは削除やミュートされているため、履歴にも残さない
		const newerHistory = untilId != null ? full.slice(0, start) : reachedTop ? [] : full.filter(x => x.id > newestId);
		// 上限で捨てた分は通常の取得で辿れるようにする
		if (history.set(newerHistory, full.filter(x => x.id < oldestId))) this.canFetchOlder.value = true;
		this.hasPagedBack = true;
		this.items.value = page;
		this.fetchOlderFailed.value = false;
		return 'ok';
	}

	private addOlderHistory(removed: T[]): void {
		// 上限で捨てた分は通常の取得で辿れるようにする
		if (this.history?.addOlder(removed)) this.canFetchOlder.value = true;
	}

	public unshiftItems(newItems: T[], trim = true): void {
		if (newItems.length === 0) return; // これやらないと余計なre-renderが走る
		this.items.value.unshift(...newItems.filter(x => !this.items.value.some(y => y.id === x.id))); // ストリーミングやポーリングのタイミングによっては重複することがあるため
		if (trim) this.trim(true);
		if (this.useShallowRef) triggerRef(this.items);
	}

	public pushItems(oldItems: T[]): void {
		if (oldItems.length === 0) return; // これやらないと余計なre-renderが走る
		this.items.value.push(...oldItems);
		if (this.useShallowRef) triggerRef(this.items);
	}

	public prepend(item: T): void {
		// 新しい側の履歴を切り離しているときは、直接先頭に足すと間の履歴が欠落するためキューに入れる
		if (this.newerWindowTargetId != null) {
			this.enqueue(item);
			return;
		}
		if (this.items.value.some(x => x.id === item.id)) return;
		this.items.value.unshift(item);
		this.trim(false);
		if (this.useShallowRef) triggerRef(this.items);
	}

	private unshiftAheadItems(newItems: T[]): void {
		if (newItems.length === 0) return;
		const existingIds = new Set(this.aheadQueue.map(x => x.id));
		const unique = newItems.filter(x => {
			if (existingIds.has(x.id)) return false;
			existingIds.add(x.id);
			return true;
		});
		if (unique.length === 0) return;
		this.aheadQueue.unshift(...unique);
		if (this.aheadQueue.length > MAX_QUEUE_ITEMS) {
			this.aheadQueue = this.aheadQueue.slice(0, MAX_QUEUE_ITEMS);
		}
		this.queuedAheadItemsCount.value = this.aheadQueue.length;
	}

	public enqueue(item: T): void {
		if (this.aheadQueue.some(x => x.id === item.id)) return;
		this.aheadQueue.unshift(item);
		if (this.aheadQueue.length > MAX_QUEUE_ITEMS) this.aheadQueue.pop();
		this.queuedAheadItemsCount.value = this.aheadQueue.length;
	}

	public releaseQueue(): void {
		// 新しい側の履歴を切り離しているときは、キューだけを繋ぐと欠落するため呼び出し側で再読込などを行う
		if (this.newerWindowTargetId != null) return;
		if (this.aheadQueue.length === 0) return; // これやらないと余計なre-renderが走る
		this.unshiftItems(this.aheadQueue);
		this.aheadQueue = [];
		this.queuedAheadItemsCount.value = 0;
	}

	public removeItem(id: string): void {
		// TODO: queueからも消す

		this.history?.remove(id);

		const index = this.items.value.findIndex(x => x.id === id);
		if (index !== -1) {
			this.items.value.splice(index, 1);
			if (this.useShallowRef) triggerRef(this.items);
		}
	}

	public updateItem(id: string, updater: (item: T) => T): void {
		// TODO: queueのも更新

		const index = this.items.value.findIndex(x => x.id === id);
		if (index !== -1) {
			const item = this.items.value[index]!;
			this.items.value[index] = updater(item);
			if (this.useShallowRef) triggerRef(this.items);
		}
	}
}
