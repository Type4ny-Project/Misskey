/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import Xev from 'xev';
import { Inject, Injectable, Scope } from '@nestjs/common';
import { bindThis } from '@/decorators.js';
import { isJsonObject } from '@/misc/json-value.js';
import type { JsonObject, JsonValue } from '@/misc/json-value.js';
import Channel, { type ChannelRequest } from '../channel.js';
import { REQUEST } from '@nestjs/core';

const ev = new Xev();

@Injectable({ scope: Scope.TRANSIENT })
export class ServerStatsChannel extends Channel {
	public readonly chName = 'serverStats';
	public static shouldShare = true;
	public static requireCredential = true as const;
	public static requireModerator = true;
	public static kind = 'read:admin:server-info';

	// 応答待ちの requestLog のリスナー。応答が届く前に切断されたら dispose で解除する
	private readonly pendingLogListeners = new Map<string, (statsLog: JsonValue) => void>();

	constructor(
		@Inject(REQUEST)
		request: ChannelRequest,
	) {
		super(request);
		//this.onStats = this.onStats.bind(this);
		//this.onMessage = this.onMessage.bind(this);
	}

	@bindThis
	public async init(params: JsonObject) {
		ev.addListener('serverStats', this.onStats);
	}

	@bindThis
	private onStats(stats: JsonObject) {
		this.send('stats', stats);
	}

	@bindThis
	public onMessage(type: string, body: JsonValue) {
		switch (type) {
			case 'requestLog':
				if (!isJsonObject(body)) return;
				if (typeof body.id !== 'string') return;
				if (typeof body.length !== 'number') return;
				this.waitForLog(`serverStatsLog:${body.id}`);
				ev.emit('requestServerStatsLog', {
					id: body.id,
					length: body.length,
				});
				break;
		}
	}

	private waitForLog(event: string) {
		if (this.pendingLogListeners.has(event)) return;

		const listener = (statsLog: JsonValue) => {
			this.pendingLogListeners.delete(event);
			this.send('statsLog', statsLog);
		};
		this.pendingLogListeners.set(event, listener);
		ev.once(event, listener);
	}

	@bindThis
	public dispose() {
		ev.removeListener('serverStats', this.onStats);
		for (const [event, listener] of this.pendingLogListeners) {
			ev.removeListener(event, listener);
		}
		this.pendingLogListeners.clear();
	}
}
