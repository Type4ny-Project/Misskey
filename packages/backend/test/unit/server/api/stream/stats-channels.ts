/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import Xev from 'xev';
import { ServerStatsService } from '@/daemons/ServerStatsService.js';
import type { MiMeta } from '@/models/_.js';
import type Connection from '@/server/api/stream/Connection.js';
import { QueueStatsChannel } from '@/server/api/stream/channels/queue-stats.js';
import { ServerStatsChannel } from '@/server/api/stream/channels/server-stats.js';

const ev = new Xev();

afterEach(() => {
	ev.removeAllListeners();
	vi.restoreAllMocks();
});

describe.each([
	{ name: 'serverStats', Channel: ServerStatsChannel, request: 'requestServerStatsLog' },
	{ name: 'queueStats', Channel: QueueStatsChannel, request: 'requestQueueStatsLog' },
])('$name', ({ name, Channel, request }) => {
	function connect() {
		const connection = mock<Connection>();
		return { connection, channel: new Channel({ id: 'ch', connection }) };
	}

	test('履歴の応答を要求元へ1回だけ送る', async () => {
		const { connection, channel } = connect();
		await channel.init({});
		const requests: unknown[] = [];
		ev.on(request, x => requests.push(x));

		channel.onMessage('requestLog', { id: 'a', length: 50 });
		expect(requests).toEqual([{ id: 'a', length: 50 }]);
		ev.emit(`${name}Log:a`, [1]);
		ev.emit(`${name}Log:a`, [2]);

		expect(connection.sendMessageToWs.mock.calls).toEqual([
			['channel', { id: 'ch', type: 'statsLog', body: [1] }],
		]);
		channel.dispose();
	});

	test('応答が届く前に切断したら待ち受けを解除する', async () => {
		const once = vi.spyOn(Xev.prototype, 'once');
		const { connection, channel } = connect();
		await channel.init({});
		channel.onMessage('requestLog', { id: 'b', length: 50 });
		channel.onMessage('requestLog', { id: 'c', length: 50 });
		const channelEv = once.mock.contexts[0] as Xev;
		const listenerCounts = () => [name, `${name}Log:b`, `${name}Log:c`].map(event => channelEv.listenerCount(event));
		expect(listenerCounts()).toEqual([1, 1, 1]);

		channel.dispose();
		expect(listenerCounts()).toEqual([0, 0, 0]);

		ev.emit(`${name}Log:b`, []);
		ev.emit(`${name}Log:c`, []);
		ev.emit(name, {});

		expect(connection.sendMessageToWs).not.toHaveBeenCalled();
	});

	test.each([
		{ id: 1, length: 50 },
		{ id: 'e' },
		{ id: 'e', length: {} },
	])('不正な履歴の要求を無視する: %j', body => {
		const { channel } = connect();
		const requests: unknown[] = [];
		ev.on(request, x => requests.push(x));

		channel.onMessage('requestLog', body);

		expect(requests).toEqual([]);
		channel.dispose();
	});
});

test('サーバー統計が無効でも履歴の要求に空の配列を返す', async () => {
	const service = new ServerStatsService(mock<MiMeta>({ enableServerMachineStats: false }));
	await service.start();
	const connection = mock<Connection>();
	const channel = new ServerStatsChannel({ id: 'ch', connection });

	channel.onMessage('requestLog', { id: 'd', length: 50 });

	expect(connection.sendMessageToWs.mock.calls).toEqual([
		['channel', { id: 'ch', type: 'statsLog', body: [] }],
	]);
	channel.dispose();
	service.dispose();
});
