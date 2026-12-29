/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';

export type FanoutTimelineName = (
	// home timeline
	| `homeTimeline:${string}`
	| `homeTimelineWithFiles:${string}` // only notes with files are included
	// local timeline
	| `localTimeline` // replies are not included
	| `localTimelineWithFiles` // only non-reply notes with files are included
	| `localTimelineWithReplies` // only replies are included
	| `localTimelineWithReplyTo:${string}` // Only replies to specific local user are included. Parameter is reply user id.

	// antenna
	| `antennaTimeline:${string}`

	// user timeline
	| `userTimeline:${string}` // replies are not included
	| `userTimelineWithFiles:${string}` // only non-reply notes with files are included
	| `userTimelineWithReplies:${string}` // only replies are included
	| `userTimelineWithChannel:${string}` // only channel notes are included, replies are included

	// user list timelines
	| `userListTimeline:${string}`
	| `userListTimelineWithFiles:${string}` // only notes with files are included

	// channel timelines
	| `channelTimeline:${string}` // replies are included

	// role timelines
	| `roleTimeline:${string}` // only public notes are included
);

export class TimelineReadError extends Error {
	constructor() {
		super('Could not read the complete timeline from Redis.');
	}
}

@Injectable()
export class FanoutTimelineService {
	constructor(
		@Inject(DI.redisForTimelines)
		private redisForTimelines: Redis.Redis,

		private idService: IdService,
	) {
	}

	@bindThis
	public push(tl: FanoutTimelineName, id: string, maxlen: number, pipeline: Redis.ChainableCommander) {
		// リモートから遅れて届いた(もしくは後から追加された)投稿日時が古い投稿が追加されるとページネーション時に問題を引き起こすため、
		// 3分以内に投稿されたものでない場合、Redisにある最古のIDより新しい場合のみ追加する
		if (this.idService.parse(id).date.getTime() > Date.now() - 1000 * 60 * 3) {
			pipeline.lpush('list:' + tl, id);
			if (Math.random() < 0.1) { // 10%の確率でトリム
				pipeline.ltrim('list:' + tl, 0, maxlen - 1);
			}
		} else {
			// 末尾のIDを取得
			this.redisForTimelines.lindex('list:' + tl, -1).then(lastId => {
				if (lastId == null || (this.idService.parse(id).date.getTime() > this.idService.parse(lastId).date.getTime())) {
					this.redisForTimelines.lpush('list:' + tl, id);
				} else {
					Promise.resolve();
				}
			});
		}
	}

	@bindThis
	public get(name: FanoutTimelineName, untilId?: string | null, sinceId?: string | null) {
		if (untilId && sinceId) {
			return this.redisForTimelines.lrange('list:' + name, 0, -1)
				.then(ids => ids.filter(id => id < untilId && id > sinceId).sort((a, b) => a > b ? -1 : 1));
		} else if (untilId) {
			return this.redisForTimelines.lrange('list:' + name, 0, -1)
				.then(ids => ids.filter(id => id < untilId).sort((a, b) => a > b ? -1 : 1));
		} else if (sinceId) {
			return this.redisForTimelines.lrange('list:' + name, 0, -1)
				.then(ids => ids.filter(id => id > sinceId).sort((a, b) => a < b ? -1 : 1));
		} else {
			return this.redisForTimelines.lrange('list:' + name, 0, -1)
				.then(ids => ids.sort((a, b) => a > b ? -1 : 1));
		}
	}

	@bindThis
	public async getMergedIds(names: FanoutTimelineName[], untilId?: string | null, sinceId?: string | null, useDbFallback = false): Promise<string[]> {
		const pipeline = this.redisForTimelines.pipeline();
		for (const n of names) {
			pipeline.lrange('list:' + n, 0, -1);
		}

		// exec 自体が成功しても、各 LRANGE は個別に失敗し得る。不完全な結果を
		// キャッシュの空振りとして扱うと、共有 Redis の障害時に DB へ負荷が集中する。
		const replies = await pipeline.exec().catch(() => { throw new TimelineReadError(); });
		if (replies == null || replies.length !== names.length) throw new TimelineReadError();

		const ids = new Set<string>();
		let oldestHomeId: string | undefined;
		for (const [index, reply] of replies.entries()) {
			if (!Array.isArray(reply)) throw new TimelineReadError();
			const [error, list] = reply;
			if (error || !Array.isArray(list)) throw new TimelineReadError();
			const isHome = useDbFallback && names.length > 1 &&
				(names[index].startsWith('homeTimeline:') || names[index].startsWith('homeTimelineWithFiles:'));
			for (const id of list) {
				if (typeof id !== 'string') throw new TimelineReadError();
				if (isHome && (oldestHomeId == null || id < oldestHomeId)) oldestHomeId = id;
				if (untilId && id >= untilId) continue;
				if (sinceId && id <= sinceId) continue;
				ids.add(id);
			}
		}
		// 各リストには遅れて届いた投稿が混ざる。重複を除いた後に一度だけ並べる。
		// ソーシャルTLでホームの範囲外までローカル投稿だけでページを進めると、
		// 間のリモート投稿を飛ばすため、境界より古い分はDBに任せる。
		if (oldestHomeId != null) {
			for (const id of ids) {
				if (id < oldestHomeId) ids.delete(id);
			}
		}
		const sorted = Array.from(ids).sort();
		return sinceId && !untilId ? sorted : sorted.reverse();
	}

	@bindThis
	public purge(name: FanoutTimelineName) {
		return this.redisForTimelines.del('list:' + name);
	}

	@bindThis
	public remove(name: FanoutTimelineName, id: string) {
		return this.redisForTimelines.lrem('list:' + name, 1, id);
	}
}
